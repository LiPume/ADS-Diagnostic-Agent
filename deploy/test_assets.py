import json
from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from assets_host import point, removed_exactly, save, selected, sha256, verify


def bundle(root, name="default", payload=b"asset"):
    file = root / "public" / "sample.mp4"
    file.parent.mkdir(parents=True)
    file.write_bytes(payload)
    manifest = {"format": 1, "scenes": [{"id": name}], "files": {
        "public/sample.mp4": {"scenes": [name], "sha256": sha256(file), "bytes": len(payload)}}}
    save(root / "manifest.json", manifest)
    return manifest


def test_verified_inventory_rejects_corruption_or_extra_files(tmp_path):
    initial = bundle(tmp_path)
    assert verify(tmp_path) == initial
    sample = tmp_path / "public/sample.mp4"
    sample.write_bytes(b"xxxxx")
    with pytest.raises(ValueError, match="mismatch"):
        verify(tmp_path)
    sample.write_bytes(b"asset")
    extra = tmp_path / "public/private.sqlite"
    extra.write_bytes(b"hidden")
    with pytest.raises(ValueError, match="Unexpected"):
        verify(tmp_path)
    extra.unlink()
    sample.unlink()
    with pytest.raises(ValueError, match="Missing"):
        verify(tmp_path)
    sample.symlink_to(tmp_path / "manifest.json")
    with pytest.raises(ValueError, match="symlink"):
        verify(tmp_path)


def test_atomic_pointer_and_exact_retirement(tmp_path):
    a, b = (tmp_path/"releases"/n for n in ("first", "second"))
    orig = bundle(a)
    new = bundle(b, "scene-0061")
    point(tmp_path, "current", a)
    assert selected(tmp_path, "current") == a
    with pytest.raises(ValueError, match="Explicit"):
        removed_exactly(orig, new, [])
    removed_exactly(orig, new, ["default"])
    point(tmp_path, "previous", a)
    point(tmp_path, "current", b)
    assert verify(selected(tmp_path, "current")) == new
    point(tmp_path, "current", selected(tmp_path, "previous"))
    assert verify(selected(tmp_path, "current")) == orig
