"""Create an original synthetic Cyber Record and exercise the normal importer. No dataset input."""
from pathlib import Path
import sys

from cyber_record.record import Record
from google.protobuf import descriptor_pb2, descriptor_pool, message_factory

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from apollo_decode import TOPICS
from apollo_store import ApolloStore

SCENE = "demo-straight"
# Compact, self-authored schema for the fields consumed by the six replay projections.
SCHEMA = {
    "Header": "timestamp_sec:d module_name:s sequence_num:i",
    "Vector": "x:d y:d theta:d",
    "Pose": "position:Vector linear_velocity:Vector linear_acceleration:Vector heading:d",
    "Obstacle": "id:i position:Vector velocity:Vector theta:d length:d width:d",
    "Point": "path_point:Vector relative_time:d v:d a:d",
    "Trajectory": "probability:d trajectory_point:*Point",
    "Forecast": "perception_obstacle:Obstacle timestamp:d is_static:b trajectory:*Trajectory",
    "PlanningData": "prediction_header:Header",
    "InputDebug": "trajectory_header:Header",
    "Lon": "speed_reference:d current_speed:d speed_error:d acceleration_reference:d current_acceleration:d",
    "Debug": "planning_data:PlanningData input_debug:InputDebug simple_lon_debug:Lon",
    "Sample": ("header:Header pose:Pose speed_mps:d throttle_percentage:d brake_percentage:d "
               "steering_percentage:d perception_obstacle:*Obstacle prediction_obstacle:*Forecast "
               "trajectory_point:*Point debug:Debug throttle:d brake:d steering_target:d"),
}


def sample_type():
    file = descriptor_pb2.FileDescriptorProto(name="driveguard_demo.proto", package="dg_demo", syntax="proto2")
    scalar = {"d": 1, "i": 5, "s": 9, "b": 8}
    for name, fields in SCHEMA.items():
        msg = file.message_type.add(name=name)
        for number, item in enumerate(fields.split(), 1):
            field_name, raw = item.split(":")
            kind = raw.lstrip("*")
            f = msg.field.add(name=field_name, number=number, label=3 if raw.startswith("*") else 1,
                              type=scalar.get(kind, 11))
            if kind not in scalar:
                f.type_name = ".dg_demo." + kind
    desc = descriptor_pool.DescriptorPool().Add(file)
    return message_factory.GetMessageClass(desc.message_types_by_name["Sample"])


def main(output, *, offset_forecast=False):
    output.mkdir(parents=True, exist_ok=True)
    scene_id = "demo-offset" if offset_forecast else SCENE
    path = output / ("自制合成演示-预测横向偏移.record" if offset_forecast else "自制合成演示-直道跟车.record")
    if path.exists():
        raise SystemExit("Choose a fresh output directory")
    Sample = sample_type()
    with Record(str(path), mode="w") as record:
        for i in range(201):
            t = i / 10
            ns = 1_000_000_000_000 + i * 100_000_000
            rows = {kind: Sample() for kind in TOPICS}
            for offset, (kind, msg) in enumerate(rows.items()):
                msg.header.timestamp_sec = (ns + offset * 1_000_000) / 1e9
                msg.header.module_name = kind
                msg.header.sequence_num = i + 1
            pose = rows["ego"].pose
            pose.position.x, pose.position.y, pose.heading = 4*t, 0, 0
            pose.linear_velocity.x, pose.linear_velocity.y = 4, 0
            pose.linear_acceleration.x = pose.linear_acceleration.y = 0
            chassis = rows["chassis"]
            chassis.speed_mps, chassis.throttle_percentage, chassis.brake_percentage = 4, 12, 0
            obj = rows["objects"].perception_obstacle.add(id=1, theta=0, length=4.4, width=1.8)
            obj.position.x, obj.position.y = 4*t + 15, 0
            obj.velocity.x, obj.velocity.y = 4, 0
            forecast = rows["prediction"].prediction_obstacle.add(timestamp=rows["prediction"].header.timestamp_sec, is_static=False)
            forecast.perception_obstacle.CopyFrom(obj)
            mode = forecast.trajectory.add(probability=1)
            plan = rows["planning"]
            plan.debug.planning_data.prediction_header.CopyFrom(rows["prediction"].header)
            for j in range(21 if offset_forecast else 11):
                dt = j / 5
                for series, x in [(plan.trajectory_point, 4*t), (mode.trajectory_point, obj.position.x)]:
                    point = series.add(relative_time=dt, v=4, a=0)
                    point.path_point.x, point.path_point.y, point.path_point.theta = x + dt*4, 0, 0
            if offset_forecast and 1 <= t <= 16:
                # The observed target stays in its lane; only its reported forecast drifts.
                for point in mode.trajectory_point:
                    point.path_point.y = 4 * point.relative_time
            control = rows["control"]
            control.debug.input_debug.trajectory_header.CopyFrom(plan.header)
            control.debug.simple_lon_debug.speed_reference = control.debug.simple_lon_debug.current_speed = 4
            control.throttle, control.brake = 12, 0
            for offset, (kind, msg) in enumerate(rows.items()):
                record.write(TOPICS[kind], msg, ns + offset*1_000_000)
    store = ApolloStore(cache_dir=output / "apollo", research_root=output)
    scene = store.build(path, scene_id)
    assert len(scene["indexed_topics"]) == 6 and scene["duration_s"] >= 20
    print(scene_id, scene["duration_s"], sum(scene["indexed_topics"].values()), scene["record_sha256"])


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--offset-forecast", action="store_true")
    args = parser.parse_args()
    main(args.output.resolve(), offset_forecast=args.offset_forecast)
