"""Individual mine detection reports, and comparing a later flight of the
same location against mines recorded earlier."""

import time

import cv2
import numpy as np

from app import config, detection
from app.geo import haversine

DRONE = (33.60000, 73.00000)
ALT = 40.0
HFOV = 73.7
W, H = 960, 540


def _object(size=40):
    """A distinctive round object with a cross, seen from above (same as test_detection.py)."""
    img = np.full((size, size, 3), 70, np.uint8)
    cv2.circle(img, (size // 2, size // 2), size // 2 - 2, (40, 180, 230), -1)
    cv2.line(img, (6, size // 2), (size - 6, size // 2), (20, 20, 20), 3)
    cv2.line(img, (size // 2, 6), (size // 2, size - 6), (20, 20, 20), 3)
    return img


def _ground(rng):
    base = rng.integers(60, 110, (H // 8, W // 8, 3), dtype=np.uint8)
    base[..., 1] += 30  # greenish fields
    return cv2.GaussianBlur(cv2.resize(base, (W, H), interpolation=cv2.INTER_NEAREST), (0, 0), 3)


def _write_inputs(tmp_path, positions_px):
    rng = np.random.default_rng(0)
    ground = _ground(rng)
    obj = _object()
    video = tmp_path / "flight.mp4"
    out = cv2.VideoWriter(str(video), cv2.VideoWriter_fourcc(*"mp4v"), 10, (W, H))
    for _ in range(30):  # 3 s at 10 fps, drone hovering
        frame = ground.copy()
        for x, y in positions_px:
            frame[y - 20:y + 20, x - 20:x + 20] = obj
        out.write(frame)
    out.release()
    srt_text = "".join(
        f"{i + 1}\n00:00:0{i},000 --> 00:00:0{i},999\n"
        f"[latitude: {DRONE[0]}] [longitude: {DRONE[1]}] [rel_alt: {ALT} abs_alt: 500] [gb_yaw: 0.0 gb_pitch: -90.0]\n\n"
        for i in range(3)
    )
    (tmp_path / "flight.srt").write_text(srt_text)
    return video, tmp_path / "flight.srt", obj


def _upload(client, tmp_path, positions, label="ATM", min_hits=2):
    video, srt_path, _ = _write_inputs(tmp_path, positions)
    with video.open("rb") as v, srt_path.open("rb") as s:
        r = client.post(
            "/api/detections",
            files={"video": ("flight.mp4", v, "video/mp4"), "telemetry": ("flight.srt", s, "text/plain")},
            data={"sample_every_s": "1", "hfov_deg": str(HFOV), "min_hits": str(min_hits), "label": label},
        )
    assert r.status_code == 200, r.text
    job_id = r.json()["job_id"]
    for _ in range(200):
        job = client.get(f"/api/jobs/{job_id}").json()
        if job["status"] in ("done", "error"):
            break
        time.sleep(0.1)
    assert job["status"] == "done", job
    return job


def test_distinct_nearby_mines_in_one_job_stay_distinct(client, app_env):
    """Regression: two clusters close together (but kept separate by
    clustering) must not collapse into one mine report just because they
    are within the cross-flight match radius of each other."""
    from app.geo import from_local

    base = (33.6, 73.0)
    p1 = from_local(*base, 0, 0)
    p2 = from_local(*base, 4, 0)  # > cluster merge_radius_m (3 m), < match radius used across flights
    clusters = [
        detection.Cluster(lat=p1[0], lng=p1[1], score=0.9, hits=2, crop=None, label="ATM", ref="a.png"),
        detection.Cluster(lat=p2[0], lng=p2[1], score=0.9, hits=2, crop=None, label="ATM", ref="a.png"),
    ]
    result = detection.save_markers(clusters, source="test.mp4", user_id=None, job_start=time.time() - 5)
    assert result["saved"] == 2

    from app import db

    with db.tx() as c:
        rows = [dict(r) for r in c.execute("SELECT serial, category, lat, lng FROM mine_reports")]
    assert len(rows) == 2
    assert rows[0]["lat"] != rows[1]["lat"] or rows[0]["lng"] != rows[1]["lng"]
    assert {r["category"] for r in rows} == {"ATM-1", "ATM-2"}
    assert len({r["serial"] for r in rows}) == 2


def test_mine_report_fields(client, app_env):
    config.REFERENCE_DIR.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(config.REFERENCE_DIR / "object.png"), _object())

    job = _upload(client, app_env, [(300, 200), (700, 380)])
    assert job["markers"] == 2

    mines = client.get("/api/mines").json()
    assert len(mines) == 2
    cats = sorted(m["category"] for m in mines)
    assert cats == ["ATM-1", "ATM-2"]
    serials = {m["serial"] for m in mines}
    assert len(serials) == 2 and all(s.startswith("MDS-") for s in serials)
    for m in mines:
        assert m["label"] == "ATM"
        assert m["identification"] == "object.png"
        assert m["status"] == "active"
        assert abs(m["self_destruct_at"] - m["created_at"] - 48 * 3600) < 1

    one = client.get(f"/api/mines/{mines[0]['id']}").json()
    assert one["serial"] == mines[0]["serial"]
    assert client.get("/api/mines/999999").status_code == 404


def test_second_flight_flags_missing_object(client, app_env):
    config.REFERENCE_DIR.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(config.REFERENCE_DIR / "object.png"), _object())

    first = _upload(client, app_env, [(300, 200), (700, 380)])
    assert first["markers"] == 2
    assert first.get("comparison_id") is None  # nothing recorded before this flight

    # Same location, same camera parameters; only one object is still there.
    second = _upload(client, app_env, [(300, 200)])
    assert second["markers"] == 1
    assert second["comparison_id"] is not None

    comp = client.get(f"/api/comparisons/{second['comparison_id']}").json()
    assert comp["source"].endswith("flight.mp4")  # saved under a randomised filename
    assert len(comp["still_visible"]) == 1
    missing = comp["requires_verification"] + comp["inconclusive"]
    assert len(missing) == 1
    assert len(comp["no_longer_present"]) == 1
    assert comp["self_destructed"] == []

    listing = client.get("/api/comparisons").json()
    assert listing[0]["id"] == second["comparison_id"]
    assert listing[0]["considered"] == 2 and listing[0]["still_visible"] == 1

    mines = {m["category"]: m for m in client.get("/api/mines").json()}
    present_cat = [m["category"] for m in mines.values() if m["status"] == "active"]
    missing_cat = [m["category"] for m in mines.values() if m["status"] == "not_detected"]
    assert len(present_cat) == 1 and len(missing_cat) == 1


def test_self_destructed_is_distinguished_from_visual_absence(client, app_env):
    config.REFERENCE_DIR.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(config.REFERENCE_DIR / "object.png"), _object())

    first = _upload(client, app_env, [(300, 200), (700, 380)])
    assert first["markers"] == 2

    from app import db

    # Find the mine at the (700, 380) position regardless of which category
    # number it happened to get (that depends on detection score, not pixel order).
    gone_at = detection.pixel_to_latlng(700, 380, W, H, *DRONE, ALT, HFOV, 0)
    mines = client.get("/api/mines").json()
    gone = min(mines, key=lambda m: haversine(*gone_at, m["lat"], m["lng"]))
    with db.tx() as c:
        c.execute("UPDATE mine_reports SET self_destruct_at = ? WHERE id = ?", (time.time() - 10, gone["id"]))

    second = _upload(client, app_env, [(300, 200)])
    comp = client.get(f"/api/comparisons/{second['comparison_id']}").json()
    assert len(comp["self_destructed"]) == 1
    assert comp["self_destructed"][0]["category"] == gone["category"]
    assert "no longer present at this location" in comp["self_destructed"][0]["statement"]
    assert "self-destruct time elapsed" in comp["self_destructed"][0]["statement"]
    assert comp["requires_verification"] == [] and comp["inconclusive"] == []


def test_delete_mine_report(client, app_env):
    config.REFERENCE_DIR.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(config.REFERENCE_DIR / "object.png"), _object())

    job = _upload(client, app_env, [(300, 200), (700, 380)])
    assert job["markers"] == 2
    mines = client.get("/api/mines").json()
    assert len(mines) == 2

    gone, kept = mines[0]["id"], mines[1]["id"]
    assert client.delete(f"/api/mines/{gone}").status_code == 200
    assert client.get(f"/api/mines/{gone}").status_code == 404
    assert client.delete(f"/api/mines/{gone}").status_code == 404  # already gone

    remaining = client.get("/api/mines").json()
    assert [m["id"] for m in remaining] == [kept]


def test_delete_comparison_report(client, app_env):
    config.REFERENCE_DIR.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(config.REFERENCE_DIR / "object.png"), _object())

    first = _upload(client, app_env, [(300, 200), (700, 380)])
    assert first["markers"] == 2
    second = _upload(client, app_env, [(300, 200)])
    comparison_id = second["comparison_id"]
    assert comparison_id is not None
    assert any(r["id"] == comparison_id for r in client.get("/api/comparisons").json())

    assert client.delete(f"/api/comparisons/{comparison_id}").status_code == 200
    assert client.get(f"/api/comparisons/{comparison_id}").status_code == 404
    assert client.delete(f"/api/comparisons/{comparison_id}").status_code == 404  # already gone
    assert not any(r["id"] == comparison_id for r in client.get("/api/comparisons").json())
