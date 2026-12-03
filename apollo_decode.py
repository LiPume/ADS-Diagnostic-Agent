"""Project the six replay topics into explicit, presence-aware fields.

The Record reader uses the protobuf descriptors embedded in the input. Transport
nanoseconds order messages. Header/simulation clocks are retained separately.
"""
from __future__ import annotations

import math

TOPICS = {
    "ego": "/apollo/localization/pose",
    "chassis": "/apollo/canbus/chassis",
    "objects": "/apollo/perception/obstacles",
    "prediction": "/apollo/prediction",
    "planning": "/apollo/planning",
    "control": "/apollo/control",
}

EXTRA_TOPICS = {
    "traffic_light": "/apollo/perception/traffic_light",
}


def field(message, path):
    for part in path.split("."):
        if not hasattr(message, "DESCRIPTOR") or part not in message.DESCRIPTOR.fields_by_name:
            return None
        try:
            if not message.HasField(part):
                return None
        except ValueError:  # Proto3 scalar defaults have no recorded presence.
            field_info = message.DESCRIPTOR.fields_by_name[part]
            if field_info.label != field_info.LABEL_REPEATED and all(f.name != part for f, _ in message.ListFields()):
                return None
        message = getattr(message, part)
    if isinstance(message, float) and not math.isfinite(message):
        return None
    return message


def enum_name(message, name):
    value = field(message, name)
    if value is None:
        return None
    item = message.DESCRIPTOR.fields_by_name[name].enum_type.values_by_number.get(value)
    return item.name if item else str(value)


def xy_speed(message, path):
    x, y = field(message, path + ".x"), field(message, path + ".y")
    return math.hypot(x, y) if x is not None and y is not None else None


def obstacle(obj):
    return {"id": field(obj, "id"), "x": field(obj, "position.x"), "y": field(obj, "position.y"),
            "heading": field(obj, "theta"), "speed_mps": xy_speed(obj, "velocity"),
            "type": enum_name(obj, "type"), "length": field(obj, "length"), "width": field(obj, "width"),
            "polygon": [[p.x, p.y] for p in getattr(obj, "polygon_point", ()) if field(p, "x") is not None and field(p, "y") is not None]}


def points(trajectory, planning=False):
    rows = []
    for p in trajectory:
        row = {"dt": field(p, "relative_time"), "x": field(p, "path_point.x"), "y": field(p, "path_point.y")}
        if planning:
            row.update(v=field(p, "v"), a=field(p, "a"), heading=field(p, "path_point.theta"))
        rows.append(row)
    return rows


def header_bytes(message, path):
    header = field(message, path)
    if header is None or any(field(header, k) is None for k in ("timestamp_sec", "module_name", "sequence_num")):
        return None
    return header.SerializeToString(deterministic=True)


def project(kind, m):
    if kind == "ego":
        pose = field(m, "pose")
        heading = field(pose, "heading")
        ax, ay = field(pose, "linear_acceleration.x"), field(pose, "linear_acceleration.y")
        a = None if None in (heading, ax, ay) else ax * math.cos(heading) + ay * math.sin(heading)
        return {"x": field(pose, "position.x"), "y": field(pose, "position.y"), "heading": heading,
                "speed_mps": xy_speed(pose, "linear_velocity"), "accel_mps2": a}
    if kind == "chassis":
        return {"speed_mps": field(m, "speed_mps"), "throttle": field(m, "throttle_percentage"),
                "brake": field(m, "brake_percentage"), "steering": field(m, "steering_percentage")}
    if kind == "objects":
        descriptor = m.DESCRIPTOR.fields_by_name.get("perception_obstacle")
        item_type = descriptor.message_type if descriptor is not None else None
        position = item_type.fields_by_name.get("position") if item_type else None
        valid_schema = (position is not None and position.message_type is not None
                        and {"x", "y"}.issubset(position.message_type.fields_by_name)
                        and descriptor.label == descriptor.LABEL_REPEATED)
        valid_status = all(field(m, key) in (None, 0) for key in ("error_code", "header.status.error_code"))
        return {"items": [obstacle(o) for o in m.perception_obstacle] if valid_schema else [],
                "observation_valid": valid_schema and valid_status}
    if kind == "prediction":
        objects = []
        for o in getattr(m, "prediction_obstacle", ()):
            base = obstacle(o.perception_obstacle)
            priority_msg = field(o, "priority")
            priority_name = enum_name(priority_msg, "priority") if priority_msg is not None else None
            base.update(
                is_static=field(o, "is_static"),
                origin_s=field(o, "timestamp"),
                priority=priority_name,
                modes=[
                    {"probability": field(mode, "probability"), "points": points(getattr(mode, "trajectory_point", ()))}
                    for mode in getattr(o, "trajectory", ())
                ],
            )
            objects.append(base)
        return {
            "items": objects,
            "perception_error_code": enum_name(m, "perception_error_code"),
            "status": enum_name(field(m, "header.status"), "error_code"),
        }
    if kind == "planning":
        decisions = []
        dec_list = field(m, "decision.object_decision.decision") or ()
        for d in dec_list:
            for action in getattr(d, "object_decision", ()):
                for descriptor, value in action.ListFields():
                    direction = (
                        enum_name(value, "type")
                        if "type" in value.DESCRIPTOR.fields_by_name
                        and value.DESCRIPTOR.fields_by_name["type"].enum_type
                        else None
                    )
                    decisions.append(
                        {
                            "id": field(d, "perception_id"),
                            "object_name": field(d, "id"),
                            "action": descriptor.name.upper(),
                            "type": direction,
                            "reason": (
                                enum_name(value, "reason_code")
                                if "reason_code" in value.DESCRIPTOR.fields_by_name
                                else None
                            ),
                        }
                    )
        estop_msg = field(m, "estop")
        main_stop = field(m, "decision.main_decision.stop")
        return {
            "points": points(getattr(m, "trajectory_point", ()), True),
            "decisions": decisions,
            "status": enum_name(field(m, "header.status"), "error_code"),
            "status_message": field(m, "header.status.msg"),
            "replan_reason": field(m, "replan_reason"),
            "is_estop": field(estop_msg, "is_estop") if estop_msg is not None else None,
            "estop_reason": field(estop_msg, "reason") if estop_msg is not None else None,
            "main_stop_reason": (
                enum_name(main_stop, "reason_code")
                if main_stop is not None and "reason_code" in main_stop.DESCRIPTOR.fields_by_name
                else None
            ),
        }
    if kind == "traffic_light":
        lights = []
        for light in getattr(m, "traffic_light", []):
            lights.append({"id": field(light, "id"), "color": enum_name(light, "color")})
        return {"lights": lights}
    lon = field(m, "debug.simple_lon_debug")
    lat = field(m, "debug.simple_lat_debug")
    return {
        "status": enum_name(field(m, "header.status"), "error_code"),
        "status_message": field(m, "header.status.msg"),
        "speed_ref": field(lon, "speed_reference"),
        "accel_ref": field(lon, "acceleration_reference"),
        "speed_actual": field(lon, "current_speed"),
        "accel_actual": field(lon, "current_acceleration"),
        "speed_error": field(lon, "speed_error"),
        "lateral_error": field(lat, "lateral_error"),
        "throttle": field(m, "throttle"),
        "brake": field(m, "brake"),
        "steering": field(m, "steering_target"),
        "accel_cmd": field(m, "acceleration"),
        "reference_x": field(lon, "current_reference_point.path_point.x"),
        "reference_y": field(lon, "current_reference_point.path_point.y"),
    }
