"""Independent complex-field and square-law references for the sample projects (SI units)."""

from cmath import exp, phase
from math import cos, degrees, isfinite, log10, pi, radians, sqrt
import csv
import json
from pathlib import Path
import argparse

N = 4096
P = 0.001
Z = 25 * 0.7
R = 50
F0 = 19_747_115_399
C = 299_792_458
FNULL = sqrt(C / (2 * 16e-6 * (1550e-9) ** 2 * 10_000))


def harmonics(fn, nmax):
    z = [fn(i * 2 * pi / N) for i in range(N)]
    return {
        n: sum(v * exp(-2j * pi * n * i / N) for i, v in enumerate(z)) / N
        for n in range(-nmax, nmax + 1)
    }


def intensity_coefficient(f, k):
    """Power beat coefficient at k for a field with complex coefficients f."""
    return sum(a * f.get(n - k, 0j).conjugate() for n, a in f.items())


def loaded(c):
    return 2 * abs(Z * c) ** 2 / R


def rf_readings(c):
    return {"powerW": loaded(c), "phaseDeg": phase(c) * 180 / pi}


def micro(n, tuning, r1, r2, fsr):
    theta = 2 * pi * (n - tuning) / fsr
    z = exp(-1j * theta)
    denom = 1 - r1 * r2 * z
    return (
        (r1 - r2 * z) / denom,
        -sqrt((1 - r1**2) * (1 - r2**2)) * exp(-0.5j * theta) / denom,
    )


def harmonic(n, branch_phase=37):
    m = {2: 0.8, 4: 2.4, 8: 4.8}[n]

    def optical(t):
        v = m * cos(t + radians(17))
        if n == 2:
            return sqrt(P) * (-exp(0.5j * v) + exp(-0.5j * v)) / 2
        return sqrt(P) * exp(1j * v)

    raw = harmonics(optical, 37)
    field = (
        raw
        if n == 2
        else {
            k: a
            * (
                micro(k, n / 2, 0.9998, 0.9998, 100)[1]
                - exp(1j * radians(branch_phase))
                * micro(k, -n / 2, 0.9998, 0.9998, 100)[1]
            )
            / 2
            for k, a in raw.items()
        }
    )
    tones = {k: loaded(intensity_coefficient(field, k)) for k in range(1, 75)}
    spur = max((k for k in tones if k != n), key=tones.get)
    return {
        "toneGHz": n,
        **rf_readings(intensity_coefficient(field, n)),
        "spurGHz": spur,
        "spurW": tones[spur],
        "suppressionDb": 10 * log10(tones[n] / tones[spur]),
        "driveW": (m * 5 / pi) ** 2 / 100,
    }


def mixer(bias=22, rf_depth=0.59):
    def intensity(t):
        a = exp(1j * (radians(bias) + rf_depth * cos(3 * t + radians(27))))
        b = exp(1j * 0.83 * cos(5 * t + radians(-42)))
        return P * abs(a + b) ** 2 / 4

    spectrum = harmonics(intensity, 8)
    return {str(k): rf_readings(spectrum[k]) for k in (2, 8)}


def ring(tuning):
    def field(t):
        v = 0.36 * cos(t)
        return sqrt(P) * (exp(1j * (pi / 2 + v / 2)) + exp(-0.5j * v)) / 2

    lines = harmonics(field, 15)
    out = {}
    for name in ("ap", "thru", "drop"):
        vals = {
            k: a
            * (1 if name == "ap" else 1j)
            / sqrt(2)
            * (
                micro(k, tuning, 0.9, 1 if name == "ap" else 0.9, 50)[
                    1 if name == "drop" else 0
                ]
            )
            for k, a in lines.items()
        }
        c = vals[0] / (lines[0] * (1 if name == "ap" else 1j) / sqrt(2))
        out[name] = {
            "carrierRe": c.real,
            "carrierIm": c.imag,
            "meanW": sum(abs(v) ** 2 for v in vals.values()),
            **rf_readings(intensity_coefficient(vals, 1)),
        }
    return out


def fiber(ssb, hz, km):
    dispersion = pi * 16e-6 * (1550e-9) ** 2 * (km * 1000) * hz**2 / C
    v = P * 0.1 * (exp(1j * dispersion) + (0 if ssb else exp(-1j * dispersion)))
    return rf_readings(v)


def references():
    return {
        "method": "4096 point periodic Fourier integration, independent ring scattering and square-law detection",
        "nullHz": FNULL,
        "quadratureGainDb": 20 * log10(Z * (10 ** ((17 - 5 - 30) / 10)) * pi / (2 * 5)),
        "harmonics": {str(n): harmonic(n) for n in (2, 4, 8)},
        "mix": mixer(),
        "rings": {str(t): ring(t) for t in (0, 3, 25)},
        "fibers": {
            top: {
                str(h): {str(k): fiber(top == "ssb", h, k) for k in (0, 10)}
                for h in (10_000_000_000, F0, 25_000_000_000)
            }
            for top in ("dsb", "ssb")
        },
    }


def check_exports(folder):
    """Compare measured coordinates, identities and values with the sample definitions."""

    def rows(name):
        with (folder / (name + ".csv")).open(encoding="utf-8-sig", newline="") as fp:
            return list(csv.DictReader(fp))

    def finite(value):
        number = float(value)
        if not isfinite(number):
            raise ValueError(f"Non-finite measurement: {value}")
        return number

    def near(a, b, limit):
        if abs(finite(a) - finite(b)) > limit:
            raise ValueError(f"{a} differs from {b}, tolerance {limit}")

    def require(row, **fields):
        for key, expected in fields.items():
            if row.get(key) != expected:
                raise ValueError(f"{key}: expected {expected!r}, got {row.get(key)!r}")

    def index(name, keys, coordinate):
        """Each required key must have exactly one measurement, in any order."""
        remaining = set(keys)
        measurements = {}
        for item in rows(name):
            key = coordinate(item)
            if key not in remaining:
                raise ValueError(f"{name}: unexpected or duplicate coordinate {key}")
            remaining.remove(key)
            measurements[key] = item
        if remaining:
            raise ValueError(f"{name}: missing coordinates {remaining}")
        return measurements

    def scan_port(row, metric, x_unit, y_unit):
        require(
            row,
            role="current",
            retained="false",
            metric=metric,
            x_unit=x_unit,
            y_unit=y_unit,
        )
        plane = json.loads(row["reference"])["plane"]
        target = json.loads(plane[plane.index("{") :])
        require(target, kind="port")
        endpoint = target["endpoint"]
        return "/".join([*endpoint["instancePath"], endpoint["portId"]])

    def pd_x(row, x_unit):
        if scan_port(row, "rf-target", x_unit, "dBm") != "pd/RF_OUT":
            raise ValueError("Expected measurement at pd/RF_OUT")
        return finite(row["x"])

    def reading(row):
        require(row, status="ok")
        return finite(row["value"])

    lengths = (0, 2.5, 5, 7.5, 10)
    for kind in ("dsb", "ssb"):
        data = index("fiber-" + kind + "-length", lengths, lambda row: pd_x(row, "km"))
        for km, row in data.items():
            wanted = fiber(kind == "ssb", F0, km)["powerW"]
            if wanted / P < 1e-15:
                # The 1D logarithmic series writes an empty value for a physical zero.
                if row["status"] == "log-zero":
                    require(row, value="")
                elif reading(row) > 10 * log10(1000 * P * 1e-14):
                    raise ValueError(
                        "DSB null exceeds the input-normalized absolute tolerance"
                    )
            else:
                near(reading(row), 10 * log10(1000 * wanted), 0.05)

    for f in (2, 8):
        name = "rf-lo-" + ("diff" if f == 2 else "sum") + "-phase"
        matches = []
        for row in rows(name):
            require(
                row,
                kind="电压复相位",
                role="current",
                stale="false",
                x_unit="GHz",
                unit="deg",
            )
            if row["series"].rpartition(" · ")[2] != "pd/RF_OUT":
                raise ValueError(f"{name}: expected pd/RF_OUT phase series")
            hz = finite(row["x"]) * 1e9
            phase_deg = finite(row["value"])
            if abs(hz - f * 1e9) <= 1:
                matches.append(phase_deg)
        if len(matches) != 1:
            raise ValueError(f"{name}: expected one target at {f} GHz")
        near(matches[0], mixer()[str(f)]["phaseDeg"], 0.01)

    def heat_cell(row):
        require(
            row,
            run_status="complete",
            stale="false",
            metric="rf-target",
            x_unit="deg",
            y_unit="dBm",
            unit="dBm",
        )
        return finite(row["x"]), finite(row["y"])

    grid = index(
        "rf-lo-rf-map",
        ((x, y) for x in (0, 22, 45) for y in (6, 9.453442865680582, 12)),
        heat_cell,
    )
    # The heatmap writes the common source/axis metadata on the first exported cell.
    metadata = [
        json.loads(row["conditions"]) for row in grid.values() if row["conditions"]
    ]
    if len(metadata) != 1:
        raise ValueError("Expected one heatmap configuration")
    definition = metadata[0]["definition"]
    require(metadata[0], project="rf-lo")
    require(
        definition["axis"],
        kind="parameter",
        binding={"instancePath": ["mod"], "parameterId": "biasDeg"},
    )
    require(
        definition["second"]["axis"],
        kind="parameter",
        binding={"instancePath": ["rf"], "parameterId": "tone1Power"},
    )
    require(
        definition["analysis"],
        id="rf-map",
        observations=[
            {
                "metricId": "rf-target",
                "target": {
                    "kind": "port",
                    "endpoint": {"instancePath": ["pd"], "portId": "RF_OUT"},
                },
            }
        ],
    )
    for (bias, input_dbm), row in grid.items():
        rf_depth = pi / 5 * sqrt(100 * 10 ** ((input_dbm - 30) / 10))
        expected = mixer(bias, rf_depth)["2"]["powerW"]
        near(reading(row), 10 * log10(1000 * expected), 0.05)

    branch = index("times-4-phase", (0, 37, 90), lambda row: pd_x(row, "deg"))
    for angle, row in branch.items():
        near(reading(row), 10 * log10(1000 * harmonic(4, angle)["powerW"]), 0.05)

    # Integer grid indices tolerate floating-point rounding in the exported GHz values.
    def ring_key(row, metric, unit):
        port = scan_port(row, metric, "GHz", unit)
        offset_ghz = finite(row["x"])
        tick = round(offset_ghz * 40)
        near(offset_ghz, tick / 40, 1e-12)
        return tick, port

    ticks = range(-200, 201)
    ap = index(
        "ring-all-pass-phase",
        ((t, "ap/THROUGH") for t in ticks),
        lambda row: ring_key(row, "ring-phase", "deg"),
    )
    for (tick, _), row in ap.items():
        h = micro(tick / 40, 0, 0.9, 1, 50)[0]
        near((reading(row) - degrees(phase(h)) + 180) % 360 - 180, 0, 1e-7)
    ports = ("ad/THROUGH", "ad/DROP")
    split = index(
        "ring-through-drop",
        ((t, p) for t in ticks for p in ports),
        lambda row: ring_key(row, "ring-power", "ratio"),
    )
    for tick in ticks:
        coefficients = micro(tick / 40, 0, 0.9, 0.9, 50)
        powers = [reading(split[tick, port]) for port in ports]
        for measured, h in zip(powers, coefficients):
            near(measured, abs(h) ** 2, 1e-12)
        near(sum(powers), 1, 1e-12)
    print(
        "Verified 1225 scalar scan readings, two mixer phase readings and 401 microring energy sums."
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "output", type=Path, nargs="?", help="Write independent reference JSON"
    )
    parser.add_argument(
        "--check-csv",
        type=Path,
        help="Check the directory exported by tests/browser/field-examples.mjs",
    )
    args = parser.parse_args()
    if not args.output and not args.check_csv:
        parser.error("pass an output path or --check-csv DIRECTORY")
    if args.output:
        args.output.write_text(
            json.dumps(references(), indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
    if args.check_csv:
        check_exports(args.check_csv)
