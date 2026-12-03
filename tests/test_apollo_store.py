"""Local fixtures exercise the genuine Cyber Record container and SQLite index."""
import sqlite3
from pathlib import Path

import pytest
from cyber_record.record import Record
from google.protobuf import descriptor_pb2, descriptor_pool, message_factory

from apollo_store import ApolloStore, pack
from apollo_views import downstream_chain, interpolate


def tiny_record(path):
    fd = descriptor_pb2.FileDescriptorProto(name="tiny_chassis_fixture.proto", package="testdata", syntax="proto2")
    msg = fd.message_type.add(name="ChassisSample")
    msg.field.add(name="speed_mps", number=1, type=1, label=1)
    msg.field.add(name="brake_percentage", number=2, type=1, label=1)
    schema = descriptor_pool.DescriptorPool().Add(fd)
    cls = message_factory.GetMessageClass(schema.message_types_by_name["ChassisSample"])
    with Record(str(path), mode="w") as writer:
        writer.write("/apollo/canbus/chassis",cls(speed_mps=0),1_000_000_000)
        writer.write("/apollo/canbus/chassis",cls(speed_mps=2.5,brake_percentage=0),3_000_000_000)


def test_real_container_sparse_topics_presence_staleness_and_cache(tmp_path):
    file = tmp_path / "small.record"
    tiny_record(file)
    store = ApolloStore(tmp_path/"cache",tmp_path)
    scene = store.build(file,"upload1")
    assert scene["topics"]["/apollo/canbus/chassis"] == 2
    assert scene["duration_s"] == 2 and not scene["capabilities"]["has_ads_modules"]
    assert not scene["historical"] and not scene["stl"]
    assert "/apollo/localization/pose" in scene["missing_topics"]
    assert store.frame("upload1",0)["chassis"]["speed_mps"] == 0
    assert store.frame("upload1",0)["chassis"]["brake"] is None
    assert store.frame("upload1",1.5)["chassis"] is None
    frame = store.frame("upload1",2)
    assert frame["chassis"]["brake"] == 0 and frame["chassis"]["speed_mps"] == 2.5
    assert frame["adjacent_frames"] == {"topic": "/apollo/canbus/chassis", "prev_s": 0, "next_s": None}
    assert store.frame("upload1", 1)["adjacent_frames"]["next_s"] == 2
    assert frame["ego"] is None and frame["receipts"][0]["status"] == "no_consumer"
    index = store.cache/"upload1.sqlite"
    stamp = index.stat().st_mtime_ns
    assert store.build(file,"upload1") == scene and index.stat().st_mtime_ns == stamp
    assert store.analyze("upload1",2,2)["samples"][0]["actual_speed_mps"] == 2.5


def test_cancel_never_publishes_and_invalid_input_is_rejected(tmp_path):
    file = tmp_path / "small.record"
    tiny_record(file)
    store = ApolloStore(tmp_path/"cache",tmp_path)
    with pytest.raises(InterruptedError):
        store.build(file,"cancelled",cancel=lambda: True)
    assert not store.list_scenes()
    store.build(file,"uploaded")
    with pytest.raises(ValueError):
        store.frame("uploaded",float("nan"))
    with pytest.raises(ValueError):
        store.analyze("uploaded",1,0)
    with pytest.raises(ValueError):
        store.scene("../unknown")
    with pytest.raises(ValueError):
        store.analyze("uploaded",0,1,2)


def test_forward_chain_refuses_ambiguous_producer_header():
    with sqlite3.connect(":memory:") as db:
        db.row_factory = sqlite3.Row
        db.execute("create table messages (id integer primary key, kind text, ns integer, seq integer, "
                   "header blob, receipt blob, payload blob)")
        db.executemany("insert into messages values (?,?,?,?,?,?,?)", [
            (1, "prediction", 10, 101, b"P", None, pack({})),
            (2, "prediction", 11, 102, b"P", None, pack({})),
            (3, "planning", 12, 201, b"A", b"P", pack({})),
            (4, "control", 13, 301, b"C", b"A", pack({})),
        ])
        pred = db.execute("select * from messages where id=1").fetchone()
        chain = downstream_chain(db, 0, pred)
        assert chain["ambiguous"] and not chain["directly_consumed"]
        assert not chain["nearest_consumed"]
        db.execute("delete from messages where id=2")
        verified = downstream_chain(db, 0, pred)
        assert verified["directly_consumed"]
        assert verified["planning_consumers"][0]["controls"][0]["seq"] == 301
        db.execute("insert into messages values (5,'planning',12,202,?,?,?)", (b"A", b"P", pack({})))
        ambiguous_plan = downstream_chain(db, 0, pred)
        assert all(p["control_count"] == 0 for p in ambiguous_plan["planning_consumers"])


def test_interpolate_rejects_extrapolation_and_missing_fields():
    points = [{"dt":0,"x":0,"y":2},{"dt":2,"x":4,"y":4}]
    assert interpolate(points,1,("x","y")) == [2,3]
    assert interpolate(points,-1,("x","y")) is None
    assert interpolate(points,1,("heading",)) is None


@pytest.fixture
def corpus():
    store = ApolloStore()
    if not all((store.cache/f"scene{i:02}.sqlite").is_file() for i in range(1,13)):
        pytest.skip("本机尚未构建有权访问的十二例缓存")
    return store


def test_real_frozen_inventory_hashes_topics_history_and_replay(corpus):
    entries = corpus.catalog()
    if not entries:
        pytest.skip("本机未挂接研究目录")
    for scene_id, frozen in entries.items():
        info = corpus.scene(scene_id)
        assert info["record_sha256"] == frozen["record_sha256"]
        assert info["filename"] == Path(frozen["canonical_record"]).name
        assert len(info["stl"]) == 19 and info["historical"]["status"]
        assert len(info["indexed_topics"]) == 6
        a = corpus.analyze(scene_id,0,info["duration_s"])
        assert len(a["samples"]) == 101
        for e in a["events"]:
            assert 0 <= e["t_s"] <= info["duration_s"]
            assert e["title"] and e["source"] and e["detail"]
        f = corpus.frame(scene_id,info["first_ego_s"])
        assert f["ego"] is not None and f["ego"]["record_ns"] == f["messages"]["ego"]["record_ns"]


def test_frozen_scene03_known_consumption_and_future_observation(corpus):
    with corpus._connection("scene03") as db:
        ns = db.execute("select ns from messages where kind='prediction' and seq=9963").fetchone()[0]
    start = int(corpus.scene("scene03")["start_ns"])
    f = corpus.frame("scene03",(ns-start)/1e9)
    target = next(o for o in f["predictions"] if o["id"]==428)
    assert min(m["error_m"] for m in target["errors_3s"]) == pytest.approx(21.36,abs=.02)
    with corpus._connection("scene03") as db:
        row = db.execute("select header from messages where kind='planning' and seq=3808").fetchone()
        downstream = db.execute("select ns from messages where kind='control' and receipt=? order by ns",(row[0],)).fetchall()
    assert len(downstream)==7
    frame = corpus.frame("scene03",(downstream[0]["ns"]-start)/1e9)
    assert [r["seq"] for r in frame["receipts"]] == [9963,3808]
    assert frame["consumed_prediction"]["seq"] == 9963
    with corpus._connection("scene03") as db:
        closest = db.execute("select ns,actual from clearance where actual is not null order by actual limit 1").fetchone()
    t = (closest["ns"]-start)/1e9
    assert corpus.analyze("scene03",t,t,428)["samples"][0]["clearance_m"] == pytest.approx(1.22290558)


def test_frozen_stop_retraction_static_motion_input_loss_and_control_reference(corpus):
    s1 = corpus.scene("scene01")
    assert any(e["source"]=="record_decision_change" and e["target_id"]==100 for e in s1["events"])
    for scene_id, target, candidate in (("scene04",130,"prediction_static_motion"),("scene09",152,"missing_input")):
        end = corpus.scene(scene_id)["duration_s"]
        assert any(e["source"]==candidate for e in corpus.analyze(scene_id,0,end,target)["events"])
    with corpus._connection("scene10") as db:
        ns = db.execute("select ns from messages where kind='control' and seq=2141").fetchone()[0]
    t = (ns-int(corpus.scene("scene10")["start_ns"]))/1e9
    row = corpus.analyze("scene10",t,t,152)["samples"][0]
    assert row["plan_speed_mps"] == pytest.approx(7.46,abs=.015)
    assert row["plan_accel_mps2"] == pytest.approx(-4)
    assert row["control_speed_ref"] == pytest.approx(10)
    assert row["control_accel_ref"] == pytest.approx(1)


def test_installed_and_imported_indexes_have_separate_storage(tmp_path):
    raw = tmp_path / "fixture.record"
    tiny_record(raw)
    library = tmp_path / "version" / "apollo"
    indexed = ApolloStore(library, tmp_path)
    indexed.build(raw, "scene03")
    (library / "maps").mkdir()
    (library / "maps/scene03.json").write_text('{"available":false}')
    (library / "scene03.config.json").write_text('{"ego_geometry":{"length":4.5,"width":2}}')

    store = ApolloStore(tmp_path / "uploads", tmp_path, builtin_dir=library)
    store.build(raw, "import-abc")
    assert [s["id"] for s in store.list_scenes()] == ["import-abc", "scene03"]
    assert store.has_portable_map("scene03")
    assert store.get_scene_geometry("scene03")["length"] == 4.5
    assert store.frame("scene03", 0)["chassis"]["speed_mps"] == 0
    with pytest.raises(ValueError, match="只读"):
        store.build(raw, "scene03")
    with pytest.raises(ValueError, match="只读"):
        store.save_scene_geometry("scene03", 3, 2)
    with pytest.raises(ValueError, match="只读"):
        store.save_scene_map("scene03", {})
    assert not (store.cache / "scene03.sqlite").exists()
