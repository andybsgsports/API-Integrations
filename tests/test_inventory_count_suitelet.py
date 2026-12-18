"""Run the inventory-count Suitelet's JavaScript checks under pytest.

The Suitelet is SuiteScript, not Python, so its checks live beside it in
``suitescript/tests/inventory_count.test.js`` and run on Node. This wrapper
exists so CI runs them with everything else; without Node it skips.
"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
CHECKS = ROOT / "suitescript" / "tests" / "inventory_count.test.js"


def test_inventory_count_suitelet_checks() -> None:
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not installed")
    result = subprocess.run(
        [node, str(CHECKS)],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
