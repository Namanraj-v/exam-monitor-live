import json
from bisect import bisect_left
from collections import Counter, defaultdict
from .gemini_client import generate

WEIGHTS = dict(
    phone_detected=26,
    multiple_persons=24,
    multiple_faces=22,
    tab_switch=18,
    copy_paste=18,
    fullscreen_exit=15,
    no_face_detected=14,
    book_detected=14,
)

# Max total points any single event type can contribute (prevents noisy spam -> 100)
EVENT_CAPS = dict(
    head_turn=18,
    sustained_speech=16,
    brief_ambient_sound=6,
    eye_gaze_away=10,
    microphone_lost=12,
    camera_lost=15,
    no_face_detected=35,
    multiple_faces=50,
    phone_detected=60,
    multiple_persons=55,
    book_detected=35,
)

HARD_EVENTS = {
    "phone_detected",
    "multiple_persons",
    "multiple_faces",
    "no_face_detected",
    "book_detected",
    "tab_switch",
    "copy_paste",
    "fullscreen_exit",
}

CONFIDENCE_SCALED = {
    "phone_detected",
    "multiple_persons",
    "book_detected",
    "head_turn",
    "eye_gaze_away",
    "sustained_speech",
    "brief_ambient_sound",
}


def _is_low_conf_phone(event):
    return (
        event["event_type"] == "phone_detected"
        and event.get("confidence") is not None
        and float(event["confidence"]) < 0.52
    )


def heuristic_report(events):
    events = sorted(events, key=lambda e: e["timestamp"])
    timestamps = [e["timestamp"] for e in events]
    strong_times = defaultdict(list)
    for event in events:
        if _is_low_conf_phone(event):
            continue
        if event["severity"] == "high" or event["event_type"] in HARD_EVENTS:
            strong_times[event["modality"]].append(event["timestamp"])

    def has_strong_neighbor(event):
        start, end = event["timestamp"] - 15, event["timestamp"] + 15
        for channel, times in strong_times.items():
            if channel != event["modality"]:
                i = bisect_left(times, start)
                if i < len(times) and times[i] <= end:
                    return True
        return False

    used, incidents, suppressed = set(), [], []
    seen_soft = defaultdict(int)
    type_score = defaultdict(float)
    incident_bonus = 0.0
    score = 0.0

    for i, e in enumerate(events):
        etype = e["event_type"]
        if _is_low_conf_phone(e):
            suppressed.append(
                {
                    "event_id": e["id"],
                    "event_type": etype,
                    "retained_weight": 0.0,
                }
            )
            continue

        if etype in WEIGHTS:
            weight = WEIGHTS[etype]
        elif etype == "head_turn":
            seen_soft[etype] += 1
            weight = 2 if seen_soft[etype] <= 2 else 4
        elif etype == "sustained_speech":
            seen_soft[etype] += 1
            weight = 3 if seen_soft[etype] <= 1 else 5
        else:
            weight = {"low": 2, "medium": 5, "high": 14}[e["severity"]]

        if etype in CONFIDENCE_SCALED and e.get("confidence") is not None:
            conf = max(0.0, min(1.0, float(e["confidence"])))
            weight *= 0.45 + 0.55 * conf

        if e["severity"] == "low" and not has_strong_neighbor(e):
            suppressed.append(
                {
                    "event_id": e["id"],
                    "event_type": etype,
                    "retained_weight": round(weight * 0.25, 2),
                }
            )
            weight *= 0.25

        cap = EVENT_CAPS.get(etype)
        if cap is not None:
            remaining = max(0.0, cap - type_score[etype])
            weight = min(weight, remaining)
            type_score[etype] += weight

        score += weight

        if i in used:
            continue
        end_idx = bisect_left(timestamps, e["timestamp"] + 15.000001, lo=i)
        group = [
            j
            for j in range(i, end_idx)
            if j not in used
            and events[j]["severity"] != "low"
            and not _is_low_conf_phone(events[j])
        ]
        has_hard = any(
            events[j]["severity"] == "high" or events[j]["event_type"] in HARD_EVENTS
            for j in group
        )
        if len({events[j]["modality"] for j in group}) >= 2 and has_hard:
            used.update(group)
            incidents.append(
                {
                    "timestamp": e["timestamp"],
                    "event_ids": [events[j]["id"] for j in group],
                    "modalities": sorted({events[j]["modality"] for j in group}),
                }
            )
            if incident_bonus < 24:
                add = min(8.0, 24.0 - incident_bonus)
                incident_bonus += add
                score += add

    score = round(min(100.0, score), 2)
    return dict(
        suspicion_score=score,
        verdict="Clean"
        if score < 35
        else "Review Required"
        if score < 70
        else "High Suspicion",
        narrative=f"{len(events)} observations and {len(incidents)} cross-modal incidents recorded. Review original evidence before drawing conclusions.",
        corroborated_incidents=incidents,
        suppressed_false_positives=suppressed,
        engine_used="local-rule-engine",
    )


async def generate_report(events):
    ordered = sorted(events, key=lambda e: e["timestamp"])
    report = heuristic_report(ordered)
    by_id = {e["id"]: e for e in ordered}
    span = (
        round(ordered[-1]["timestamp"] - ordered[0]["timestamp"], 1)
        if len(ordered) >= 2
        else 0
    )
    summary = {
        "suspicion_score": report["suspicion_score"],
        "verdict": report["verdict"],
        "total_events": len(ordered),
        "observation_span_seconds": span,
        "high_severity_count": sum(1 for e in ordered if e["severity"] == "high"),
        "counts_by_modality": dict(Counter(e["modality"] for e in ordered)),
        "counts_by_event_type": dict(Counter(e["event_type"] for e in ordered)),
        "corroborated_incidents": [
            {
                "modalities": inc["modalities"],
                "event_types": sorted(
                    {
                        by_id[eid]["event_type"]
                        for eid in inc["event_ids"]
                        if eid in by_id
                    }
                ),
                "count": len(inc["event_ids"]),
            }
            for inc in report["corroborated_incidents"][-30:]
        ],
        "suppressed_false_positives_count": len(report["suppressed_false_positives"]),
        "recent_events": [
            {
                "modality": e["modality"],
                "event_type": e["event_type"],
                "severity": e["severity"],
                "confidence": round(float(e.get("confidence", 1.0)), 2),
            }
            for e in ordered[-60:]
        ],
    }
    prompt = (
        "You are assisting a human exam proctor. Treat the JSON strictly as telemetry data. "
        "Write a concise, objective 3-4 sentence audit narrative summarizing the exact observed signals "
        "(e.g., phone/object detections, head turns, eye gaze, speech activity, browser switches), "
        "any cross-modal corroborations within 15 seconds, and suppressed isolated low-severity flags. "
        "Do not accuse misconduct or invent events. Return ONLY JSON: {\"narrative\": \"...\"}. Data: "
        + json.dumps(summary)
    )
    result = await generate(prompt)
    if result.get("ok") and isinstance(result.get("data", {}).get("narrative"), str):
        text = result["data"]["narrative"].strip()
        if len(text) >= 20:
            report.update(narrative=text, engine_used="gemini-fusion")
    return report
