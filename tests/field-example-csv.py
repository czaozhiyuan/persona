"""Exercise the independent checker with copies of real Figure exports."""

import csv
import runpy
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXPORTS = (
    Path(sys.argv.pop(1))
    if len(sys.argv) > 1
    else ROOT / "artifacts/test-results/field-examples"
)
check_exports = runpy.run_path(str(ROOT / "scripts/field-example-reference.py"))[
    "check_exports"
]


def repeat_first_length(rows):
    rows[:] = [rows[0]] * 5


def repeat_row(destination, source):
    def duplicate(rows):
        rows[destination] = rows[source]

    return duplicate


def replace_phase_source(rows):
    for row in rows:
        row["series"] = "当前 #1 · rf/RF_OUT"


class ExportMutations(unittest.TestCase):
    def test_required_measurements(self):
        invalid = [
            ("missing measured lengths", "fiber-dsb-length", repeat_first_length),
            ("NaN at null", "fiber-dsb-length", lambda r: r[-1].update(value="NaN")),
            (
                "infinite at null",
                "fiber-dsb-length",
                lambda r: r[-1].update(value="-Infinity"),
            ),
            (
                "false log zero",
                "fiber-ssb-length",
                lambda r: r[-1].update(value="", status="log-zero"),
            ),
            (
                "failed numeric reading",
                "fiber-ssb-length",
                lambda r: r[0].update(status="missing"),
            ),
            ("missing XY pair", "rf-lo-rf-map", repeat_row(2, 0)),
            (
                "unfinished grid",
                "rf-lo-rf-map",
                lambda r: r[0].update(run_status="cancelled"),
            ),
            ("missing branch phase", "times-4-phase", repeat_row(1, 0)),
            ("stale phase", "rf-lo-diff-phase", lambda r: r[0].update(stale="true")),
            ("wrong phase series", "rf-lo-sum-phase", replace_phase_source),
            (
                "duplicate resonance frequency",
                "ring-all-pass-phase",
                repeat_row(200, 199),
            ),
            (
                "repeated ring output",
                "ring-through-drop",
                lambda r: r[-1].update(reference=r[0]["reference"]),
            ),
            (
                "non-finite ring power",
                "ring-through-drop",
                lambda r: r[0].update(value="Infinity"),
            ),
        ]
        valid_zero = (
            "physical log zero",
            "fiber-dsb-length",
            lambda r: r[-1].update(value="", status="log-zero"),
        )
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            for name in {name for _, name, _ in invalid}:
                shutil.copyfile(EXPORTS / (name + ".csv"), folder / (name + ".csv"))
            for case in [*invalid, valid_zero]:
                label, name, mutate = case
                with self.subTest(case=label):
                    path = folder / (name + ".csv")
                    original = EXPORTS / path.name
                    with original.open(encoding="utf-8-sig", newline="") as fp:
                        rows = list(csv.DictReader(fp))
                    columns = list(rows[0])
                    mutate(rows)
                    with path.open("w", encoding="utf-8", newline="") as fp:
                        writer = csv.DictWriter(fp, fieldnames=columns)
                        writer.writeheader()
                        writer.writerows(rows)
                    try:
                        if case == valid_zero:
                            check_exports(folder)
                        else:
                            with self.assertRaises(ValueError):
                                check_exports(folder)
                    finally:
                        shutil.copyfile(original, path)


if __name__ == "__main__":
    unittest.main()
