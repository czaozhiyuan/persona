"""Independent complex-field and square-law references for the sample projects (SI units)."""

from cmath import exp, phase
from math import cos, degrees, log10, pi, radians, sqrt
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
    """Compare the actual offline Figure CSV values with independent reference functions."""

    def rows(name):
        with (folder / (name + ".csv")).open(encoding="utf-8-sig", newline="") as fp:
            records = list(csv.DictReader(fp))
        if not records:
            raise ValueError(name + " contains no data")
        return records

    def near(a, b, limit):
        if abs(a - b) > limit:
            raise ValueError(f"{a} differs from {b}, tolerance {limit}")

    for kind in ("dsb", "ssb"):
        data = rows("fiber-" + kind + "-length")
        near(len(data), 5, 0)
        for item in data:
            p = 10 ** ((float(item["value"]) - 30) / 10)
            wanted = fiber(kind == "ssb", F0, float(item["x"]))["powerW"]
            if wanted / P < 1e-15:
                near(p / P, 0, 1e-14)
            else:
                near(10 * log10(p / wanted), 0, 0.05)

    for f in (2, 8):
        name = "rf-lo-" + ("diff" if f == 2 else "sum") + "-phase"
        data = [
            v
            for v in rows(name)
            if v["kind"] == "电压复相位" and abs(float(v["x"]) * 1e9 - f * 1e9) <= 1
        ]
        near(len(data), 1, 0)
        near(float(data[0]["value"]), mixer()[str(f)]["phaseDeg"], 0.01)

    grid = rows("rf-lo-rf-map")
    near(len(grid), 9, 0)
    for item in grid:
        rf_depth = pi / 5 * sqrt(100 * 10 ** ((float(item["y"]) - 30) / 10))
        expected = mixer(float(item["x"]), rf_depth)["2"]["powerW"]
        near(float(item["value"]), 10 * log10(1000 * expected), 0.05)
    branch = rows("times-4-phase")
    near(len(branch), 3, 0)
    for item in branch:
        power = harmonic(4, float(item["x"]))["powerW"]
        near(float(item["value"]), 10 * log10(1000 * power), 0.05)

    ap = rows("ring-all-pass-phase")
    near(len(ap), 401, 0)
    for item in ap:
        h = micro(float(item["x"]), 0, 0.9, 1, 50)[0]
        near((float(item["value"]) - degrees(phase(h)) + 180) % 360 - 180, 0, 1e-7)
    split = rows("ring-through-drop")
    near(len(split), 802, 0)
    energy = {}
    for item in split:
        freq = float(item["x"])
        h = micro(freq, 0, 0.9, 0.9, 50)[int("DROP" in item["reference"])]
        w = float(item["value"])
        near(w, abs(h) ** 2, 1e-12)
        energy[freq] = energy.get(freq, 0) + w
    near(len(energy), 401, 0)
    for total in energy.values():
        near(total, 1, 1e-12)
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
