import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { StarterPackFileMap } from "./nle-declarative-packs.js";

/**
 * Standard external `stdio` plugin package for Blender 4.2+ / 5.x (`blender-studio`).
 *
 * Runs 100% through Orbis's public `stdio` JSON-RPC 2.0 plugin runtime (`plugin.json` + `worker.mjs`) —
 * zero privileged `builtin` backdoor in `@orbis/host`.
 *
 * Deliberately streamlined around the zero-threshold showstopper experience:
 * - Lossless Clean Full-Bleed 3D Viewport (preserving pre-existing user fullscreen)
 * - 1-Tap Kinetic Iridescent Studio Showcase (isolated in an Orbis-owned `Scene`)
 * - 60Hz Phone IMU Crane Virtual Camera + Live Keyframe Recording
 * - 24-Detent Rotary Timeline Dial + Optical `f-stop` Bokeh + Key Light Orbit + Geometric Morph + 1080p HQ Render
 */

export const ORBIS_BLENDER_BRIDGE_MANAGED_MARKER = "# orbis-managed-blender-stage-bridge: v4";
const MANAGED_HEADER_PREFIX = "# orbis-managed-blender-stage-bridge:";
const VERSION_DIR_RE = /^(\d+)\.(\d+)$/;

export const ORBIS_BLENDER_STAGE_BRIDGE_PY = `${ORBIS_BLENDER_BRIDGE_MANAGED_MARKER}
# Auto-managed by Orbis Host for Native Mode (Stage) Blender 3D Director Console.
# Zero-Idle Tax: 1 daemon thread blocked in socket.accept() on 127.0.0.1:0, 0 bpy.app.timers when idle.

from __future__ import annotations

import atexit
import json
import math
import os
import queue
import secrets
import socket
import tempfile
import threading
import time
from pathlib import Path

import bpy
from mathutils import Euler, Vector

SHOWCASE_TAG_KEY = "_orbis_studio_showcase"
SHOWCASE_SCENE_NAME = "Orbis Studio"
HTTP_VERBS = (b"GET ", b"POST ", b"PUT ", b"DELETE ", b"HEAD ", b"OPTIONS ", b"CONNECT ", b"PATCH ")


def _resolve_state_dir() -> Path:
    env_dir = os.environ.get("ORBIS_STATE_DIR", "").strip()
    if env_dir:
        return Path(env_dir)
    return Path.home() / ".orbis"


def _preferred_eevee_engine() -> str:
    try:
        items = [it.identifier for it in bpy.types.RenderSettings.bl_rna.properties["engine"].enum_items]
        if "BLENDER_EEVEE_NEXT" in items:
            return "BLENDER_EEVEE_NEXT"
        if "BLENDER_EEVEE" in items:
            return "BLENDER_EEVEE"
    except Exception:
        pass
    return "BLENDER_EEVEE_NEXT"


def _find_primary_view3d():
    wm = getattr(bpy.context, "window_manager", None)
    if wm is None:
        return None, None, None, None, None
    best = (None, None, None, None, None)
    best_pixels = -1
    for win in wm.windows:
        scr = win.screen
        if scr is None:
            continue
        for area in scr.areas:
            if area.type != "VIEW_3D":
                continue
            pixels = area.width * area.height
            if pixels <= best_pixels:
                continue
            reg = next((r for r in area.regions if r.type == "WINDOW"), None)
            space = next((s for s in area.spaces if s.type == "VIEW_3D"), None)
            best = (win, scr, area, reg, space)
            best_pixels = pixels
    return best


class OrbisBlenderDirectorBridge:
    def __init__(self) -> None:
        self.pid = os.getpid()
        self.token = secrets.token_hex(32)
        self.state_dir = _resolve_state_dir()
        self.endpoint_file = self.state_dir / f"blender-bridge-{self.pid}.json"
        self._cmd_queue: queue.Queue = queue.Queue()
        self._conn_lock = threading.Lock()
        self._active_conn: socket.socket | None = None
        self._conn_epoch = 0
        self._timer_running = False

        self._saved_space_flags: dict[str, bool] | None = None
        self._owned_fullscreen_screen_name: str | None = None
        self._user_origin_scene_name: str | None = None
        self._headless_active_scene_name: str | None = None

        self._imu_active = False
        self._imu_anchor: tuple | None = None
        self._record_cam_keys = False
        self._geo_morph_pct = 35.0
        self._light_angle_deg = 42.0
        self._rendering = False
        self._last_surface_sig = ""
        self._last_pushed_state: dict = {}
        self._last_emit_ts = 0.0

    def start(self) -> None:
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind(("127.0.0.1", 0))
        srv.listen(4)
        port = srv.getsockname()[1]

        self.state_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = self.state_dir / f".blender-bridge-{self.pid}.{secrets.token_hex(4)}.tmp"
        payload = json.dumps(
            {
                "pid": self.pid,
                "port": port,
                "token": self.token,
                "blenderVersion": bpy.app.version_string,
            }
        ).encode("utf-8")
        fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, payload)
        finally:
            os.close(fd)
        os.replace(str(tmp_path), str(self.endpoint_file))
        atexit.register(self._cleanup_endpoint_file)

        if _orbis_persistent_load_post not in bpy.app.handlers.load_post:
            bpy.app.handlers.load_post.append(_orbis_persistent_load_post)

        t = threading.Thread(target=self._accept_loop, args=(srv,), name="orbis-stage-bridge", daemon=True)
        t.start()

    def _cleanup_endpoint_file(self) -> None:
        try:
            self.endpoint_file.unlink(missing_ok=True)
        except Exception:
            pass

    def _accept_loop(self, srv: socket.socket) -> None:
        while True:
            try:
                conn, _addr = srv.accept()
            except Exception:
                break
            threading.Thread(target=self._client_loop, args=(conn,), daemon=True).start()

    def _client_loop(self, conn: socket.socket) -> None:
        conn.settimeout(4.0)
        authed = False
        my_epoch = 0
        buf = b""
        try:
            while True:
                chunk = conn.recv(8192)
                if not chunk:
                    break
                buf += chunk
                if not authed and any(buf.lstrip().upper().startswith(v) for v in HTTP_VERBS):
                    return
                if len(buf) > 262144:
                    return
                while b"\\n" in buf:
                    raw_line, buf = buf.split(b"\\n", 1)
                    line = raw_line.strip()
                    if not line:
                        continue
                    try:
                        msg = json.loads(line.decode("utf-8"))
                    except Exception:
                        if not authed:
                            return
                        continue

                    if not authed:
                        if (
                            msg.get("method") == "auth"
                            and isinstance(msg.get("token"), str)
                            and secrets.compare_digest(msg["token"], self.token)
                        ):
                            authed = True
                            conn.settimeout(None)
                            with self._conn_lock:
                                prev = self._active_conn
                                self._conn_epoch += 1
                                my_epoch = self._conn_epoch
                                self._active_conn = conn
                            if prev is not None and prev is not conn:
                                try:
                                    prev.close()
                                except Exception:
                                    pass
                            self._send_json(conn, {"id": msg.get("id"), "ok": True, "pid": self.pid})
                        else:
                            self._send_json(conn, {"id": msg.get("id"), "ok": False, "error": "unauthorized"})
                            return
                        continue

                    self._dispatch_main_thread(conn, my_epoch, msg)
        except Exception:
            pass
        finally:
            should_restore = False
            with self._conn_lock:
                if self._active_conn is conn and self._conn_epoch == my_epoch:
                    self._active_conn = None
                    should_restore = True
            try:
                conn.close()
            except Exception:
                pass
            if should_restore:
                self._enqueue_main(my_epoch, {"method": "_disconnect_cleanup"}, None)

    def _send_json(self, conn: socket.socket, obj: dict) -> None:
        try:
            conn.sendall((json.dumps(obj, ensure_ascii=False) + "\\n").encode("utf-8"))
        except Exception:
            pass

    def _emit_to_active(self, epoch: int, obj: dict) -> None:
        with self._conn_lock:
            if self._conn_epoch != epoch or self._active_conn is None:
                return
            conn = self._active_conn
        self._send_json(conn, obj)

    def _dispatch_main_thread(self, conn: socket.socket, epoch: int, msg: dict) -> None:
        done = threading.Event()
        box: dict = {}
        self._enqueue_main(epoch, msg, (done, box))
        if done.wait(timeout=62.0):
            reply = box.get("reply")
            if reply is not None:
                self._send_json(conn, reply)

    def _enqueue_main(self, epoch: int, msg: dict, waiter) -> None:
        self._cmd_queue.put((epoch, msg, waiter))
        if not self._timer_running and not bpy.app.background:
            self._timer_running = True
            bpy.app.timers.register(self._drain_main_queue, first_interval=0.0)

    def _drain_main_queue(self):
        while True:
            try:
                epoch, msg, waiter = self._cmd_queue.get_nowait()
            except queue.Empty:
                break
            reply = self._execute_on_main(epoch, msg)
            if waiter is not None:
                done, box = waiter
                box["reply"] = reply
                done.set()

        with self._conn_lock:
            alive = self._active_conn is not None
        if not alive and self._cmd_queue.empty():
            self._timer_running = False
            return None
        return 0.016

    def on_file_loaded(self) -> None:
        self._saved_space_flags = None
        self._owned_fullscreen_screen_name = None
        self._user_origin_scene_name = None
        self._headless_active_scene_name = None
        self._imu_active = False
        self._imu_anchor = None
        self._record_cam_keys = False
        with self._conn_lock:
            has_conn = self._active_conn is not None
        if has_conn:
            self._attach_scene_handlers()
            self._push_live_diff(min_interval=0.0)

    def _attach_scene_handlers(self) -> None:
        if self._on_frame_or_deps not in bpy.app.handlers.frame_change_post:
            bpy.app.handlers.frame_change_post.append(self._on_frame_or_deps)
        if self._on_frame_or_deps not in bpy.app.handlers.depsgraph_update_post:
            bpy.app.handlers.depsgraph_update_post.append(self._on_frame_or_deps)

    def _detach_scene_handlers(self) -> None:
        if self._on_frame_or_deps in bpy.app.handlers.frame_change_post:
            bpy.app.handlers.frame_change_post.remove(self._on_frame_or_deps)
        if self._on_frame_or_deps in bpy.app.handlers.depsgraph_update_post:
            bpy.app.handlers.depsgraph_update_post.remove(self._on_frame_or_deps)

    def _on_frame_or_deps(self, *_args) -> None:
        self._push_live_diff(min_interval=0.06)

    def _push_live_diff(self, min_interval: float) -> None:
        with self._conn_lock:
            epoch = self._conn_epoch
            has_conn = self._active_conn is not None
        if not has_conn:
            return
        now = time.monotonic()
        sig = self._surface_signature()
        if sig != self._last_surface_sig:
            self._last_emit_ts = now
            surface = self.build_surface()
            state = self.collect_state()
            self._last_pushed_state = dict(state)
            self._emit_to_active(epoch, {"method": "surface.updated", "surface": surface, "state": state})
            return
        if now - self._last_emit_ts < min_interval:
            return
        self._last_emit_ts = now
        next_state = self.collect_state()
        patch = {k: v for k, v in next_state.items() if self._last_pushed_state.get(k) != v}
        if patch:
            self._last_pushed_state.update(patch)
            self._emit_to_active(epoch, {"method": "state.patch", "patch": patch})

    def _active_scene(self):
        win, _scr, _area, _reg, _space = _find_primary_view3d()
        if win is not None and win.scene is not None:
            return win.scene
        if self._headless_active_scene_name and self._headless_active_scene_name in bpy.data.scenes:
            return bpy.data.scenes[self._headless_active_scene_name]
        return bpy.context.scene

    def _list_cameras(self, scene) -> list:
        cams = [o for o in scene.objects if o.type == "CAMERA"]
        cams.sort(key=lambda o: o.name)
        return cams[:3]

    def _enter_clean_viewport(self) -> None:
        win, scr, area, reg, space = _find_primary_view3d()
        if space is None or scr is None:
            return
        if self._saved_space_flags is None:
            self._saved_space_flags = {
                "show_region_toolbar": bool(getattr(space, "show_region_toolbar", True)),
                "show_region_ui": bool(getattr(space, "show_region_ui", True)),
                "show_region_header": bool(getattr(space, "show_region_header", True)),
                "show_gizmo": bool(getattr(space, "show_gizmo", True)),
            }
        space.show_region_toolbar = False
        space.show_region_ui = False
        if not bool(getattr(scr, "show_fullscreen", False)) and win is not None and area is not None and reg is not None:
            try:
                with bpy.context.temp_override(window=win, screen=scr, area=area, region=reg):
                    bpy.ops.screen.screen_full_area(use_hide_panels=True)
                if bool(getattr(win.screen, "show_fullscreen", False)):
                    self._owned_fullscreen_screen_name = win.screen.name
            except Exception:
                pass

    def _restore_clean_viewport(self) -> None:
        win, scr, area, reg, space = _find_primary_view3d()
        if (
            self._owned_fullscreen_screen_name is not None
            and win is not None
            and scr is not None
            and area is not None
            and reg is not None
            and bool(getattr(scr, "show_fullscreen", False))
        ):
            try:
                with bpy.context.temp_override(window=win, screen=scr, area=area, region=reg):
                    bpy.ops.screen.screen_full_area(use_hide_panels=True)
            except Exception:
                pass
        self._owned_fullscreen_screen_name = None
        _w2, _s2, _a2, _r2, space2 = _find_primary_view3d()
        target_space = space2 or space
        if target_space is not None and self._saved_space_flags is not None:
            for k, v in self._saved_space_flags.items():
                if hasattr(target_space, k):
                    try:
                        setattr(target_space, k, v)
                    except Exception:
                        pass
        self._saved_space_flags = None

    def _is_clean_viewport_active(self) -> bool:
        _win, scr, _area, _reg, space = _find_primary_view3d()
        if scr is not None and bool(getattr(scr, "show_fullscreen", False)):
            return True
        if space is not None:
            return not bool(getattr(space, "show_region_toolbar", True)) and not bool(getattr(space, "show_region_ui", True))
        return self._saved_space_flags is not None

    def _surface_signature(self) -> str:
        scene = self._active_scene()
        in_showcase = "1" if bool(scene.get(SHOWCASE_TAG_KEY)) else "0"
        has_origin = "1" if (self._user_origin_scene_name and self._user_origin_scene_name in bpy.data.scenes) else "0"
        cams = "|".join(c.name for c in self._list_cameras(scene))
        return f"{scene.name}#{in_showcase}#{has_origin}#{cams}"

    def build_surface(self) -> dict:
        scene = self._active_scene()
        in_showcase = bool(scene.get(SHOWCASE_TAG_KEY))
        can_return_origin = bool(
            in_showcase
            and self._user_origin_scene_name
            and self._user_origin_scene_name in bpy.data.scenes
            and self._user_origin_scene_name != scene.name
        )
        cams = self._list_cameras(scene)
        self._last_surface_sig = self._surface_signature()

        cam_options = [{"id": "FREE", "label": "自由", "labelEn": "Free"}]
        for idx, cam in enumerate(cams):
            zh = cam.get("_orbis_label_zh") if isinstance(cam.get("_orbis_label_zh"), str) else (cam.name[:8] or f"机位{idx + 1}")
            en = cam.get("_orbis_label_en") if isinstance(cam.get("_orbis_label_en"), str) else (cam.name[:8] or f"Cam {idx + 1}")
            cam_options.append({"id": f"CAM:{cam.name}", "label": zh, "labelEn": en})

        showcase_label_zh = "返回原工程" if can_return_origin else ("重置光影展台" if in_showcase else "一键光影展台")
        showcase_label_en = "Back to Project" if can_return_origin else ("Reset Studio" if in_showcase else "3D Showcase")

        visual_sliders: list[dict] = []
        if in_showcase:
            visual_sliders.append(
                {
                    "kind": "slider",
                    "id": "geo_morph",
                    "label": "星环几何生长",
                    "labelEn": "Kinetic Growth",
                    "icon": "sparkles",
                    "min": 0,
                    "max": 100,
                    "step": 1,
                    "unit": "%",
                    "precision": 0,
                }
            )
        visual_sliders.extend(
            [
                {
                    "kind": "slider",
                    "id": "dof_fstop",
                    "label": "光圈景深虚化",
                    "labelEn": "Optical Bokeh f/",
                    "icon": "camera.aperture",
                    "min": 0.8,
                    "max": 16.0,
                    "step": 0.2,
                    "unit": "f",
                    "precision": 1,
                },
                {
                    "kind": "slider",
                    "id": "light_angle",
                    "label": "主光环绕流转",
                    "labelEn": "Key Light Orbit",
                    "icon": "sun.max.fill",
                    "min": 0,
                    "max": 360,
                    "step": 1,
                    "unit": "°",
                    "precision": 0,
                },
                {
                    "kind": "slider",
                    "id": "lens_mm",
                    "label": "电影镜头焦段",
                    "labelEn": "Focal Length",
                    "icon": "viewfinder",
                    "min": 18,
                    "max": 135,
                    "step": 1,
                    "unit": "mm",
                    "precision": 0,
                },
            ]
        )

        return {
            "pluginId": "blender-studio",
            "title": "Blender 3D 体感导演台",
            "titleEn": "Blender 3D Director Deck",
            "shortTitle": "3D 导演台",
            "shortTitleEn": "3D Director",
            "icon": "cube.transparent.fill",
            "status": {
                "id": "studio_status",
                "actionId": "showcase_action",
                "actionLabel": showcase_label_zh,
                "actionLabelEn": showcase_label_en,
                "actionIcon": "sparkles",
            },
            "pinnedIds": ["rec_cam_toggle", "clean_viewport", "render_hq"],
            "sections": [
                {
                    "id": "crane_director",
                    "title": "60Hz 体感摇臂与机位",
                    "titleEn": "60Hz Gyro Crane & Cameras",
                    "controls": [
                        {
                            "kind": "imu",
                            "id": "director_imu",
                            "label": "按住体感摇臂运镜",
                            "labelEn": "Hold for Gyro Crane Camera",
                            "icon": "gyroscope",
                            "tone": "accent",
                            "wide": True,
                            "hint": "按住倾斜手机实时推拉环绕运镜",
                            "hintEn": "Hold & tilt phone to orbit virtual camera",
                        },
                        *(
                            [
                                {
                                    "kind": "segmented",
                                    "id": "camera_slot",
                                    "label": "机位",
                                    "labelEn": "Camera",
                                    "options": cam_options,
                                }
                            ]
                            if len(cam_options) >= 2
                            else []
                        ),
                    ],
                },
                {
                    "id": "optics_lighting",
                    "title": "几何生长 · 光学虚化与布光",
                    "titleEn": "Morph · Optical Bokeh & Lighting",
                    "controls": visual_sliders,
                },
                {
                    "id": "timeline_output",
                    "title": "时间轴飞梭与实拍出图",
                    "titleEn": "Timeline Dial & HQ Render",
                    "controls": [
                        {
                            "kind": "dial",
                            "id": "timeline_dial",
                            "label": "逐帧时间轴 · 外圈播放穿梭",
                            "labelEn": "Frame Jog · Outer Shuttle",
                            "shuttle": True,
                            "stepLabel": "1f",
                        },
                        {
                            "kind": "button",
                            "id": "rec_cam_toggle",
                            "label": "实拍录运镜",
                            "labelEn": "Rec Cam Keys",
                            "icon": "record.circle",
                            "behavior": "toggle",
                            "tone": "danger",
                        },
                        {
                            "kind": "button",
                            "id": "clean_viewport",
                            "label": "纯净全画幅",
                            "labelEn": "Clean View",
                            "icon": "arrow.up.left.and.arrow.down.right",
                            "behavior": "toggle",
                        },
                        {
                            "kind": "button",
                            "id": "render_hq",
                            "label": "1080p 出图",
                            "labelEn": "HQ Render",
                            "icon": "camera.shutter.button.fill",
                            "behavior": "tap",
                            "tone": "accent",
                        },
                    ],
                },
            ],
        }

    def collect_state(self) -> dict:
        scene = self._active_scene()
        _win, scr, _area, _reg, space = _find_primary_view3d()
        r3d = getattr(space, "region_3d", None) if space is not None else None
        cam = scene.camera
        cam_slot = "FREE"
        if cam is not None and (r3d is None or getattr(r3d, "view_perspective", "CAMERA") == "CAMERA"):
            cam_slot = f"CAM:{cam.name}"
        lens_mm = 50
        fstop = 2.8
        if cam is not None and getattr(cam, "data", None) is not None:
            lens_mm = int(round(float(getattr(cam.data, "lens", 50.0))))
            dof = getattr(cam.data, "dof", None)
            if dof is not None:
                fstop = round(float(getattr(dof, "aperture_fstop", 2.8)), 1)
        elif space is not None:
            lens_mm = int(round(float(getattr(space, "lens", 50.0))))

        is_playing = False
        if scr is not None:
            is_playing = bool(getattr(scr, "is_animation_playing", False))

        in_showcase = bool(scene.get(SHOWCASE_TAG_KEY))
        rec_tag = " · ● REC" if self._record_cam_keys else ""
        title_tag = "虹彩星盘展台" if in_showcase else scene.name
        status_text = f"{title_tag} · F{scene.frame_current}/{scene.frame_end} · {lens_mm}mm f/{fstop}{rec_tag}"

        return {
            "studio_status": {
                "text": status_text,
                "tone": "live" if self._record_cam_keys else ("accent" if in_showcase else "neutral"),
            },
            "director_imu": self._imu_active,
            "camera_slot": cam_slot,
            "geo_morph": round(self._geo_morph_pct),
            "dof_fstop": fstop,
            "light_angle": round(self._light_angle_deg) % 360,
            "lens_mm": max(18, min(135, lens_mm)),
            "timeline_dial": "▶" if is_playing else f"F{scene.frame_current}",
            "rec_cam_toggle": self._record_cam_keys,
            "clean_viewport": self._is_clean_viewport_active(),
            "render_hq": self._rendering,
        }

    def _focus_pivot(self, scene) -> Vector:
        crystal = scene.objects.get("Orbis_Crystal_Core")
        if crystal is not None:
            return crystal.location.copy()
        meshes = [o for o in scene.objects if o.type == "MESH" and not o.name.startswith("Orbis_Backdrop")]
        if meshes:
            return meshes[0].location.copy()
        return Vector((0.0, 0.0, 0.8))

    def _ensure_director_camera(self, scene, space):
        cam = scene.camera
        if cam is None or cam.type != "CAMERA":
            cams = self._list_cameras(scene)
            if cams:
                cam = cams[0]
            else:
                cdata = bpy.data.cameras.new("Orbis_Director_Cam")
                cdata.lens = 45.0
                cam = bpy.data.objects.new("Orbis_Director_Cam", cdata)
                cam["_orbis_label_zh"] = "导演机"
                cam["_orbis_label_en"] = "Director"
                scene.collection.objects.link(cam)
                piv = self._focus_pivot(scene)
                cam.location = piv + Vector((0.0, -5.2, 1.4))
                direction = piv - cam.location
                cam.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler("XYZ")
            scene.camera = cam
        r3d = getattr(space, "region_3d", None) if space is not None else None
        if r3d is not None:
            r3d.view_perspective = "CAMERA"
        return cam

    def _begin_imu_camera(self, scene, space) -> None:
        cam = self._ensure_director_camera(scene, space)
        piv = self._focus_pivot(scene)
        rel = cam.location - piv
        radius = max(1.4, rel.length)
        az = math.atan2(rel.y, rel.x)
        el = math.asin(max(-0.95, min(0.95, rel.z / radius)))
        self._imu_anchor = (cam.name, piv, radius, az, el)
        self._imu_active = True

    def _update_imu_camera(self, scene, space, pitch_deg: float, yaw_deg: float, roll_deg: float) -> None:
        if not self._imu_active or self._imu_anchor is None:
            self._begin_imu_camera(scene, space)
        if self._imu_anchor is None:
            return
        cam_name, piv, radius, base_az, base_el = self._imu_anchor
        cam = scene.objects.get(cam_name) or self._ensure_director_camera(scene, space)
        az = base_az - math.radians(yaw_deg * 1.45)
        el = max(math.radians(-68.0), min(math.radians(76.0), base_el + math.radians(pitch_deg * 1.15)))
        cos_el = math.cos(el)
        offset = Vector((radius * cos_el * math.cos(az), radius * cos_el * math.sin(az), radius * math.sin(el)))
        cam.location = piv + offset
        look_quat = (piv - cam.location).to_track_quat("-Z", "Y")
        roll_quat = Euler((0.0, 0.0, math.radians(max(-35.0, min(35.0, roll_deg * 0.65)))), "XYZ").to_quaternion()
        cam.rotation_euler = (look_quat @ roll_quat).to_euler("XYZ")

        if self._record_cam_keys:
            f = scene.frame_current
            cam.keyframe_insert(data_path="location", frame=f)
            cam.keyframe_insert(data_path="rotation_euler", frame=f)

    def _apply_showcase_morph(self, scene, pct: float) -> None:
        t = pct / 100.0
        crystal = scene.objects.get("Orbis_Crystal_Core")
        if crystal is not None:
            s = 0.85 + 0.55 * t
            crystal.scale = (s, s, 0.85 + 0.78 * t)
            for mod in crystal.modifiers:
                if mod.type == "SIMPLE_DEFORM":
                    mod.angle = math.radians(18.0 + 135.0 * t)
        for idx, ring_name in enumerate(("Orbis_Gyro_Ring_1", "Orbis_Gyro_Ring_2", "Orbis_Gyro_Ring_3")):
            ring = scene.objects.get(ring_name)
            if ring is not None:
                spread = 1.0 + t * (0.22 + idx * 0.16)
                ring.scale = (spread, spread, 1.0 + t * 0.3)

    def _apply_light_orbit(self, scene, deg: float) -> None:
        rad = math.radians(deg)
        piv = self._focus_pivot(scene)
        key_lt = scene.objects.get("Orbis_Key_Light")
        if key_lt is None:
            lights = [o for o in scene.objects if o.type == "LIGHT"]
            key_lt = lights[0] if lights else None
        if key_lt is not None:
            pos = piv + Vector((4.2 * math.cos(rad), 4.2 * math.sin(rad), 3.4))
            key_lt.location = pos
            key_lt.rotation_euler = (piv - pos).to_track_quat("-Z", "Y").to_euler("XYZ")

    def build_or_reset_showcase(self) -> None:
        win, _scr, _area, _reg, _space = _find_primary_view3d()
        cur_scene = self._active_scene()
        is_factory = (
            not bool(cur_scene.get(SHOWCASE_TAG_KEY))
            and not bpy.data.filepath
            and not bpy.data.is_dirty
            and set(o.name for o in cur_scene.objects).issubset({"Cube", "Camera", "Light"})
        )

        if bool(cur_scene.get(SHOWCASE_TAG_KEY)) or is_factory:
            target = cur_scene
        else:
            if self._user_origin_scene_name is None:
                self._user_origin_scene_name = cur_scene.name
            existing_owned = next((s for s in bpy.data.scenes if bool(s.get(SHOWCASE_TAG_KEY))), None)
            if existing_owned is not None:
                target = existing_owned
            else:
                name = SHOWCASE_SCENE_NAME if SHOWCASE_SCENE_NAME not in bpy.data.scenes else "Orbis Studio Showcase"
                target = bpy.data.scenes.new(name)
                target[SHOWCASE_TAG_KEY] = True
            if win is not None:
                win.scene = target
            else:
                self._headless_active_scene_name = target.name

        cols = [target.collection, *target.collection.children_recursive]
        for obj in list(target.objects):
            for col in cols:
                if obj.name in col.objects:
                    col.objects.unlink(obj)
            if obj.users == 0:
                bpy.data.objects.remove(obj)

        target[SHOWCASE_TAG_KEY] = True
        target.frame_start = 1
        target.frame_end = 240
        target.frame_set(1)
        target.render.fps = 60
        target.render.resolution_x = 1920
        target.render.resolution_y = 1080
        target.render.engine = _preferred_eevee_engine()

        try:
            vs = target.view_settings
            looks = [it.identifier for it in vs.bl_rna.properties["look"].enum_items]
            if "AgX - High Contrast" in looks:
                vs.look = "AgX - High Contrast"
        except Exception:
            pass

        def _make_mat(name: str, base_rgba, metallic: float, roughness: float, transmission: float = 0.0, coat: float = 0.0):
            mat = bpy.data.materials.new(name)
            mat.use_nodes = True
            bsdf = next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
            if bsdf is not None:
                for sock, val in (
                    ("Base Color", base_rgba),
                    ("Metallic", metallic),
                    ("Roughness", roughness),
                    ("Transmission Weight", transmission),
                    ("Coat Weight", coat),
                    ("IOR", 1.52),
                ):
                    if sock in bsdf.inputs:
                        bsdf.inputs[sock].default_value = val
            return mat

        stage_mat = _make_mat("Orbis_Dark_Porcelain", (0.025, 0.028, 0.036, 1.0), 0.15, 0.24)
        crystal_mat = _make_mat("Orbis_Crystal_Glass", (0.76, 0.90, 1.0, 1.0), 0.08, 0.04, transmission=0.92, coat=1.0)
        ring_mats = [
            _make_mat("Orbis_Titanium_Cyan", (0.36, 0.82, 0.98, 1.0), 0.96, 0.11, coat=0.9),
            _make_mat("Orbis_Titanium_Gold", (0.98, 0.76, 0.44, 1.0), 0.96, 0.13, coat=0.9),
            _make_mat("Orbis_Titanium_Violet", (0.68, 0.52, 0.98, 1.0), 0.96, 0.12, coat=0.9),
        ]

        import bmesh

        # Studio pedestal floor
        floor_mesh = bpy.data.meshes.new("Orbis_Backdrop_Floor")
        bm = bmesh.new()
        bmesh.ops.create_circle(bm, cap_ends=True, radius=14.0, segments=64)
        bm.to_mesh(floor_mesh)
        bm.free()
        floor_obj = bpy.data.objects.new("Orbis_Backdrop_Floor", floor_mesh)
        floor_obj.data.materials.append(stage_mat)
        target.collection.objects.link(floor_obj)

        # Faceted Crystal Core
        core_mesh = bpy.data.meshes.new("Orbis_Crystal_Core")
        bm = bmesh.new()
        bmesh.ops.create_icosphere(bm, subdivisions=2, radius=0.92)
        bm.to_mesh(core_mesh)
        bm.free()
        core_obj = bpy.data.objects.new("Orbis_Crystal_Core", core_mesh)
        core_obj.location = (0.0, 0.0, 1.35)
        core_obj.data.materials.append(crystal_mat)
        bev = core_obj.modifiers.new("CrystalBevel", "BEVEL")
        bev.width = 0.03
        bev.segments = 2
        deform = core_obj.modifiers.new("CrystalTwist", "SIMPLE_DEFORM")
        deform.deform_method = "TWIST"
        deform.angle = math.radians(45.0)
        target.collection.objects.link(core_obj)

        # 3-Axis Iridescent Titanium Gyro Rings with animated 240-frame orbital motion
        for idx, (radius, tube, tilt_deg) in enumerate(((1.55, 0.055, 24.0), (1.95, 0.048, -38.0), (2.38, 0.04, 58.0))):
            rmesh = bpy.data.meshes.new(f"Orbis_Gyro_Ring_{idx + 1}")
            bm = bmesh.new()
            segs, rsegs = 72, 20
            verts_grid = []
            for i in range(segs):
                th = 2.0 * math.pi * i / segs
                row = []
                for j in range(rsegs):
                    ph = 2.0 * math.pi * j / rsegs
                    rr = radius + tube * math.cos(ph)
                    row.append(bm.verts.new((rr * math.cos(th), rr * math.sin(th), tube * math.sin(ph))))
                verts_grid.append(row)
            for i in range(segs):
                ni = (i + 1) % segs
                for j in range(rsegs):
                    nj = (j + 1) % rsegs
                    bm.faces.new((verts_grid[i][j], verts_grid[ni][j], verts_grid[ni][nj], verts_grid[i][nj]))
            bm.to_mesh(rmesh)
            bm.free()
            for poly in rmesh.polygons:
                poly.use_smooth = True
            robj = bpy.data.objects.new(f"Orbis_Gyro_Ring_{idx + 1}", rmesh)
            robj.location = (0.0, 0.0, 1.35)
            robj.data.materials.append(ring_mats[idx])
            target.collection.objects.link(robj)

            robj.rotation_euler = (math.radians(tilt_deg), math.radians(idx * 30.0), 0.0)
            robj.keyframe_insert(data_path="rotation_euler", frame=1)
            robj.rotation_euler = (
                math.radians(tilt_deg),
                math.radians(idx * 30.0 + (360.0 if idx % 2 == 0 else -360.0)),
                math.radians(360.0),
            )
            robj.keyframe_insert(data_path="rotation_euler", frame=240)

        # 3-Point Cinema Soft Lighting
        piv = Vector((0.0, 0.0, 1.35))
        for lname, color, energy, size, pos in (
            ("Orbis_Key_Light", (1.0, 0.94, 0.88), 420.0, 2.8, (3.2, -2.8, 3.6)),
            ("Orbis_Cyan_Fill", (0.42, 0.82, 1.0), 260.0, 3.4, (-3.8, -1.6, 2.4)),
            ("Orbis_Rim_Light", (0.78, 0.56, 1.0), 380.0, 2.2, (0.4, 3.9, 3.1)),
        ):
            ldata = bpy.data.lights.new(lname, type="AREA")
            ldata.color = color
            ldata.energy = energy
            ldata.size = size
            lobj = bpy.data.objects.new(lname, ldata)
            lobj.location = pos
            lobj.rotation_euler = (piv - Vector(pos)).to_track_quat("-Z", "Y").to_euler("XYZ")
            target.collection.objects.link(lobj)

        # 2 Cinema Cameras (Hero + Macro Bokeh)
        for cname, zh, en, lens, fstop, pos in (
            ("Orbis_Hero_Cam", "主镜", "Hero", 48.0, 1.8, (0.0, -5.4, 2.1)),
            ("Orbis_Macro_Cam", "特写", "Macro", 85.0, 1.2, (2.3, -2.6, 1.65)),
        ):
            cdata = bpy.data.cameras.new(cname)
            cdata.lens = lens
            cdata.dof.use_dof = True
            cdata.dof.focus_object = core_obj
            cdata.dof.aperture_fstop = fstop
            cobj = bpy.data.objects.new(cname, cdata)
            cobj["_orbis_label_zh"] = zh
            cobj["_orbis_label_en"] = en
            cobj.location = pos
            cobj.rotation_euler = (piv - Vector(pos)).to_track_quat("-Z", "Y").to_euler("XYZ")
            target.collection.objects.link(cobj)
            if cname == "Orbis_Hero_Cam":
                target.camera = cobj

        self._geo_morph_pct = 35.0
        self._apply_showcase_morph(target, self._geo_morph_pct)

        _w, _s, _a, _r, space = _find_primary_view3d()
        if space is not None:
            try:
                space.shading.type = "RENDERED"
            except Exception:
                pass
            r3d = getattr(space, "region_3d", None)
            if r3d is not None:
                r3d.view_perspective = "CAMERA"

    def _set_animation_playback(self, want_play: bool, reverse: bool = False) -> None:
        win, scr, area, reg, _space = _find_primary_view3d()
        if scr is None:
            return
        cur_playing = bool(getattr(scr, "is_animation_playing", False))
        try:
            if not want_play:
                if cur_playing:
                    if win is not None and area is not None and reg is not None:
                        with bpy.context.temp_override(window=win, screen=scr, area=area, region=reg):
                            bpy.ops.screen.animation_cancel(restore_frame=False)
                    else:
                        bpy.ops.screen.animation_cancel(restore_frame=False)
            else:
                if cur_playing:
                    bpy.ops.screen.animation_cancel(restore_frame=False)
                if win is not None and area is not None and reg is not None:
                    with bpy.context.temp_override(window=win, screen=scr, area=area, region=reg):
                        bpy.ops.screen.animation_play(reverse=reverse)
                else:
                    bpy.ops.screen.animation_play(reverse=reverse)
        except Exception:
            pass

    def _execute_on_main(self, epoch: int, msg: dict):
        method = msg.get("method")
        req_id = msg.get("id")

        if method == "_disconnect_cleanup":
            self._imu_active = False
            self._imu_anchor = None
            self._record_cam_keys = False
            self._detach_scene_handlers()
            self._restore_clean_viewport()
            return None

        if method == "activate":
            if bool(msg.get("autoCleanViewport", True)):
                self._enter_clean_viewport()
            self._attach_scene_handlers()
            surface = self.build_surface()
            state = self.collect_state()
            self._last_pushed_state = dict(state)
            return {"id": req_id, "ok": True, "surface": surface, "state": state}

        if method == "deactivate":
            self._imu_active = False
            self._imu_anchor = None
            self._record_cam_keys = False
            self._detach_scene_handlers()
            self._restore_clean_viewport()
            return {"id": req_id, "ok": True}

        if method == "invoke":
            return {"id": req_id, "ok": True, **self._handle_invoke(msg)}

        return {"id": req_id, "ok": False, "error": "unknown_method"}

    def _handle_invoke(self, msg: dict) -> dict:
        control_id = str(msg.get("controlId", ""))
        event = str(msg.get("event", ""))
        value = msg.get("value")
        imu = msg.get("imu")

        scene = self._active_scene()
        win, _scr, _area, _reg, space = _find_primary_view3d()
        notice_zh = None
        notice_en = None
        surface_changed = False
        rendered_path = None

        if control_id == "showcase_action" and event == "tap":
            in_showcase = bool(scene.get(SHOWCASE_TAG_KEY))
            if (
                in_showcase
                and self._user_origin_scene_name
                and self._user_origin_scene_name in bpy.data.scenes
                and self._user_origin_scene_name != scene.name
            ):
                orig = bpy.data.scenes[self._user_origin_scene_name]
                if win is not None:
                    win.scene = orig
                else:
                    self._headless_active_scene_name = orig.name
                self._user_origin_scene_name = None
                surface_changed = True
                notice_zh, notice_en = "已切回原工程场景", "Restored original project scene"
            else:
                existing_owned = next((s for s in bpy.data.scenes if bool(s.get(SHOWCASE_TAG_KEY))), None)
                if not in_showcase and existing_owned is not None:
                    self._user_origin_scene_name = scene.name
                    if win is not None:
                        win.scene = existing_owned
                    else:
                        self._headless_active_scene_name = existing_owned.name
                    surface_changed = True
                    notice_zh, notice_en = "已进入虹彩星盘 3D 展台", "Entered Kinetic Iridescent Studio"
                else:
                    self.build_or_reset_showcase()
                    surface_changed = True
                    notice_zh, notice_en = "已生成虹彩星盘 3D 体感展台", "Generated Kinetic Iridescent Studio"

        elif control_id == "director_imu":
            if event == "down":
                self._begin_imu_camera(scene, space)
            elif event == "imu" and isinstance(imu, dict):
                self._update_imu_camera(
                    scene,
                    space,
                    float(imu.get("pitch", 0.0)),
                    float(imu.get("yaw", 0.0)),
                    float(imu.get("roll", 0.0)),
                )
            elif event == "up":
                self._imu_active = False
                self._imu_anchor = None

        elif control_id == "camera_slot" and isinstance(value, str):
            r3d = getattr(space, "region_3d", None) if space is not None else None
            if value == "FREE":
                if r3d is not None:
                    r3d.view_perspective = "PERSP"
            elif value.startswith("CAM:"):
                cam_obj = scene.objects.get(value[4:])
                if cam_obj is not None and cam_obj.type == "CAMERA":
                    scene.camera = cam_obj
                    if r3d is not None:
                        r3d.view_perspective = "CAMERA"

        elif control_id == "geo_morph" and isinstance(value, (int, float)):
            self._geo_morph_pct = max(0.0, min(100.0, float(value)))
            self._apply_showcase_morph(scene, self._geo_morph_pct)

        elif control_id == "dof_fstop" and isinstance(value, (int, float)):
            fstop = max(0.8, min(16.0, float(value)))
            cam = self._ensure_director_camera(scene, space)
            if cam is not None and cam.data is not None:
                cam.data.dof.use_dof = True
                cam.data.dof.aperture_fstop = fstop
                if cam.data.dof.focus_object is None and cam.data.dof.focus_distance <= 0.05:
                    piv = self._focus_pivot(scene)
                    cam.data.dof.focus_distance = max(0.5, (cam.location - piv).length)

        elif control_id == "light_angle" and isinstance(value, (int, float)):
            self._light_angle_deg = float(value) % 360.0
            self._apply_light_orbit(scene, self._light_angle_deg)

        elif control_id == "lens_mm" and isinstance(value, (int, float)):
            mm = max(18.0, min(135.0, float(value)))
            cam = self._ensure_director_camera(scene, space)
            if cam is not None and cam.data is not None:
                cam.data.lens = mm

        elif control_id == "timeline_dial":
            if event == "change" and isinstance(value, (int, float)):
                self._set_animation_playback(False)
                span = max(1, scene.frame_end - scene.frame_start + 1)
                nxt = scene.frame_start + ((scene.frame_current - scene.frame_start + int(round(value))) % span)
                scene.frame_set(nxt)
            elif event == "shuttle" and isinstance(value, (int, float)):
                spd = int(round(value))
                if spd == 0:
                    self._set_animation_playback(False)
                else:
                    self._set_animation_playback(True, reverse=(spd < 0))

        elif control_id == "rec_cam_toggle" and event == "tap":
            self._record_cam_keys = not self._record_cam_keys
            if self._record_cam_keys:
                notice_zh, notice_en = "已开启实拍运镜关键帧录制", "Live camera keyframe recording armed"
            else:
                notice_zh, notice_en = "已结束运镜录制", "Camera keyframe recording stopped"

        elif control_id == "clean_viewport" and event == "tap":
            if self._is_clean_viewport_active():
                self._restore_clean_viewport()
            else:
                self._enter_clean_viewport()

        elif control_id == "render_hq" and event == "tap" and not self._rendering:
            self._rendering = True
            try:
                self._ensure_director_camera(scene, space)
                out_dir = Path(tempfile.gettempdir()) / "orbis-blender-renders"
                out_dir.mkdir(parents=True, exist_ok=True)
                out_file = out_dir / f"orbis-render-{int(time.time() * 1000)}.png"
                prev_path = scene.render.filepath
                prev_fmt = scene.render.image_settings.file_format
                try:
                    scene.render.filepath = str(out_file)
                    scene.render.image_settings.file_format = "PNG"
                    bpy.ops.render.render(write_still=True, scene=scene.name)
                finally:
                    scene.render.filepath = prev_path
                    scene.render.image_settings.file_format = prev_fmt
                if out_file.exists():
                    rendered_path = str(out_file)
                    notice_zh, notice_en = "1080p 渲染完成 · 已推送至剪贴板", "1080p Render Ready · Copied to clipboard"
            finally:
                self._rendering = False

        res: dict = {}
        if surface_changed:
            res["surface"] = self.build_surface()
        state = self.collect_state()
        self._last_pushed_state = dict(state)
        res["statePatch"] = state
        if notice_zh:
            res["notice"] = notice_zh
        if notice_en:
            res["noticeEn"] = notice_en
        if rendered_path:
            res["renderedFilePath"] = rendered_path
        return res


_ORBIS_BRIDGE_SINGLETON: OrbisBlenderDirectorBridge | None = None


@bpy.app.handlers.persistent
def _orbis_persistent_load_post(*_args) -> None:
    if _ORBIS_BRIDGE_SINGLETON is not None:
        _ORBIS_BRIDGE_SINGLETON.on_file_loaded()


def register() -> None:
    global _ORBIS_BRIDGE_SINGLETON
    if _ORBIS_BRIDGE_SINGLETON is not None:
        return
    if os.environ.get("ORBIS_DISABLE_BLENDER_STAGE_BRIDGE") == "1":
        return
    bridge = OrbisBlenderDirectorBridge()
    bridge.start()
    _ORBIS_BRIDGE_SINGLETON = bridge


if __name__ == "__main__":
    register()
`;

const BLENDER_STDIO_WORKER_MJS = `// Standard Orbis Stage stdio JSON-RPC 2.0 plugin worker for blender-studio.
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const stateDir = process.env.ORBIS_STAGE_STATE_DIR || join(homedir(), ".orbis");
let bridgeSocket = null;
let bridgeRl = null;
let bridged = false;
let nextBridgeId = 1;
let nextHostId = 10000;
const bridgePending = new Map();

function writeStdout(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function callHost(method, params = {}) {
  const id = nextHostId++;
  writeStdout({ jsonrpc: "2.0", id, method, params });
}

function buildFallbackSurface() {
  return {
    pluginId: "blender-studio",
    title: "Blender 3D 体感导演台",
    titleEn: "Blender 3D Director Deck",
    shortTitle: "3D 导演台",
    shortTitleEn: "3D Director",
    icon: "cube.transparent.fill",
    status: {
      id: "studio_status",
      actionId: "relaunch_blender_bridge",
      actionLabel: "优雅重启接入",
      actionLabelEn: "Graceful Relaunch",
      actionIcon: "arrow.clockwise.circle.fill",
    },
    pinnedIds: ["relaunch_blender_bridge", "fallback_play"],
    sections: [
      {
        id: "bridge_guide",
        title: "导演桥已就绪 · 保存后重启即可挂载",
        titleEn: "Director Bridge Ready · Save & Relaunch",
        controls: [
          {
            kind: "button",
            id: "relaunch_blender_bridge",
            label: "安全退出并重开 Blender 接入体感导演台",
            labelEn: "Quit Safely & Reopen with 3D Director Bridge",
            icon: "sparkles",
            behavior: "tap",
            tone: "accent",
            wide: true,
          },
          {
            kind: "button",
            id: "fallback_play",
            label: "播放 / 暂停",
            labelEn: "Play / Pause",
            icon: "playpause.fill",
            behavior: "tap",
          },
          {
            kind: "button",
            id: "fallback_full",
            label: "切换全屏视口",
            labelEn: "Fullscreen Area",
            icon: "arrow.up.left.and.arrow.down.right",
            behavior: "tap",
          },
        ],
      },
    ],
  };
}

function buildFallbackState() {
  return {
    studio_status: {
      text: "当前 Blender 早于插件桥启动 · 点右侧安全重开即可开启 60Hz 体感运镜",
      tone: "warning",
    },
  };
}

function closeBridge() {
  for (const [id, p] of bridgePending.entries()) {
    clearTimeout(p.timer);
    bridgePending.delete(id);
    p.reject(new Error("bridge_closed"));
  }
  bridgeRl?.close();
  bridgeRl = null;
  if (bridgeSocket && !bridgeSocket.destroyed) {
    bridgeSocket.destroy();
  }
  bridgeSocket = null;
  bridged = false;
}

function callBridge(method, params = {}, timeoutMs = 8000) {
  if (!bridgeSocket || bridgeSocket.destroyed) {
    return Promise.reject(new Error("bridge_unavailable"));
  }
  const id = nextBridgeId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      bridgePending.delete(id);
      reject(new Error("bridge_timeout:" + method));
    }, timeoutMs);
    timer.unref?.();
    bridgePending.set(id, { resolve, reject, timer });
    bridgeSocket.write(JSON.stringify({ id, method, ...params }) + "\\n");
  });
}

async function discoverEndpoint(pid) {
  const file = join(stateDir, "blender-bridge-" + pid + ".json");
  for (let i = 0; i < 14; i++) {
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8"));
        if (parsed.pid === pid && Number.isInteger(parsed.port) && typeof parsed.token === "string") {
          return parsed;
        }
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

async function connectBridge(pid) {
  const ep = await discoverEndpoint(pid);
  if (!ep) return null;
  const sock = await new Promise((resolve, reject) => {
    const s = createConnection({ host: "127.0.0.1", port: ep.port }, () => resolve(s));
    s.setNoDelay(true);
    s.once("error", reject);
  }).catch(() => null);
  if (!sock) return null;

  bridgeSocket = sock;
  bridgeRl = createInterface({ input: sock, crlfDelay: Infinity });
  bridgeRl.on("line", (line) => {
    const t = line.trim();
    if (!t.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(t);
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const p = bridgePending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      bridgePending.delete(msg.id);
      if (msg.ok === false) p.reject(new Error(String(msg.error || "bridge_err")));
      else p.resolve(msg);
      return;
    }
    if (msg.method === "surface.updated" && msg.surface) {
      writeStdout({ jsonrpc: "2.0", method: "surface.updated", params: { surface: msg.surface, state: msg.state || {} } });
    } else if (msg.method === "state.patch" && msg.patch) {
      writeStdout({ jsonrpc: "2.0", method: "state.patch", params: { patch: msg.patch } });
    }
  });
  sock.on("close", () => closeBridge());
  sock.on("error", () => closeBridge());

  try {
    const authRes = await callBridge("auth", { token: ep.token }, 2500);
    if (!authRes.ok) {
      closeBridge();
      return null;
    }
    const actRes = await callBridge("activate", { autoCleanViewport: true }, 4000);
    bridged = true;
    return { surface: actRes.surface, state: actRes.state || {} };
  } catch {
    closeBridge();
    return null;
  }
}

const stdinRl = createInterface({ input: process.stdin, crlfDelay: Infinity });
stdinRl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (typeof msg.method !== "string") return;
  const id = msg.id;
  const params = msg.params || {};

  try {
    if (msg.method === "activate") {
      if (typeof params.pid === "number" && params.pid > 0) {
        const live = await connectBridge(params.pid);
        if (live) {
          writeStdout({ jsonrpc: "2.0", id, result: live });
          return;
        }
      }
      writeStdout({ jsonrpc: "2.0", id, result: { surface: buildFallbackSurface(), state: buildFallbackState() } });
      return;
    }

    if (msg.method === "invoke") {
      if (!bridged) {
        if (params.event === "tap") {
          if (params.controlId === "relaunch_blender_bridge") {
            callHost("host.relaunch_target", {});
          } else if (params.controlId === "fallback_play") {
            callHost("host.send_keys", { key: "Space", action: "press" });
          } else if (params.controlId === "fallback_full") {
            callHost("host.send_keys", { key: "Space", action: "press", modifiers: ["ctrl", "alt"] });
          }
        }
        writeStdout({ jsonrpc: "2.0", id, result: {} });
        return;
      }

      const timeoutMs = params.controlId === "render_hq" ? 60000 : 8000;
      const res = await callBridge(
        "invoke",
        {
          controlId: params.controlId,
          event: params.event,
          ...(params.value !== undefined ? { value: params.value } : {}),
          ...(params.imu !== undefined ? { imu: params.imu } : {}),
        },
        timeoutMs,
      );
      if (typeof res.renderedFilePath === "string" && res.renderedFilePath.length > 0) {
        callHost("host.clipboard_write_files", { paths: [res.renderedFilePath] });
      }
      writeStdout({
        jsonrpc: "2.0",
        id,
        result: {
          ...(res.surface ? { surface: res.surface } : {}),
          ...(res.statePatch ? { statePatch: res.statePatch } : {}),
          ...(res.notice ? { notice: res.notice } : {}),
          ...(res.noticeEn ? { noticeEn: res.noticeEn } : {}),
        },
      });
      return;
    }

    if (msg.method === "interrupt") {
      if (bridged) {
        await callBridge("invoke", { controlId: "director_imu", event: "up" }, 1000).catch(() => {});
        await callBridge("invoke", { controlId: "timeline_dial", event: "shuttle", value: 0 }, 1000).catch(() => {});
      }
      writeStdout({ jsonrpc: "2.0", id, result: { ok: true } });
      return;
    }

    if (msg.method === "deactivate") {
      if (bridged) {
        await callBridge("deactivate", { reason: params.reason }, 1200).catch(() => {});
      }
      closeBridge();
      writeStdout({ jsonrpc: "2.0", id, result: { ok: true } });
      process.exit(0);
    }
  } catch (err) {
    writeStdout({ jsonrpc: "2.0", id, error: err instanceof Error ? err.message : String(err) });
  }
});
`;

export const BLENDER_STUDIO_STARTER_PACK: StarterPackFileMap = {
  id: "blender-studio",
  trustedStdio: true,
  files: {
    "plugin.json": `${JSON.stringify(
      {
        schemaVersion: 1,
        id: "blender-studio",
        match: {
          bundleIds: ["org.blenderfoundation.blender"],
          exeStems: ["blender"],
          appNames: ["Blender"],
        },
        runtime: {
          kind: "stdio",
          command: "$node",
          args: ["worker.mjs"],
          activateTimeoutMs: 5500,
        },
      },
      null,
      2,
    )}\n`,
    "worker.mjs": BLENDER_STDIO_WORKER_MJS,
    "orbis_stage_bridge.py": ORBIS_BLENDER_STAGE_BRIDGE_PY,
  },
};

function defaultBlenderUserBaseDir(platform: NodeJS.Platform): string {
  const home = homedir();
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "Blender");
  }
  if (platform === "win32") {
    const appData = process.env.APPDATA || join(home, "AppData", "Roaming");
    return join(appData, "Blender Foundation", "Blender");
  }
  return join(home, ".config", "blender");
}

function discoverInstalledMajorMinorVersions(platform: NodeJS.Platform, userBase: string): string[] {
  const versions = new Set<string>();
  if (existsSync(userBase)) {
    try {
      for (const entry of readdirSync(userBase, { withFileTypes: true })) {
        if (entry.isDirectory() && VERSION_DIR_RE.test(entry.name)) {
          versions.add(entry.name);
        }
      }
    } catch {
      // Ignore unreadable user dir.
    }
  }

  if (platform === "darwin") {
    for (const appRoot of ["/Applications", "/Volumes/WD1TB/Applications"]) {
      const resDir = join(appRoot, "Blender.app", "Contents", "Resources");
      if (!existsSync(resDir)) continue;
      try {
        for (const entry of readdirSync(resDir, { withFileTypes: true })) {
          if (entry.isDirectory() && VERSION_DIR_RE.test(entry.name)) {
            versions.add(entry.name);
          }
        }
      } catch {
        // Ignore unreadable bundle resources.
      }
    }
  } else if (platform === "win32") {
    const pf = process.env.ProgramFiles || "C:\\Program Files";
    const bfDir = join(pf, "Blender Foundation");
    if (existsSync(bfDir)) {
      try {
        for (const entry of readdirSync(bfDir, { withFileTypes: true })) {
          const m = /^Blender\s+(\d+\.\d+)/i.exec(entry.name);
          if (entry.isDirectory() && m?.[1]) {
            versions.add(m[1]);
          }
        }
      } catch {
        // Ignore unreadable Program Files dir.
      }
    }
  }

  return [...versions].filter((v) => {
    const [maj, min] = v.split(".").map(Number);
    return (maj ?? 0) > 4 || ((maj ?? 0) === 4 && (min ?? 0) >= 2);
  });
}

/**
 * Idempotently installs or upgrades `orbis_stage_bridge.py` in Blender 4.2+/5.x user startup dirs,
 * strictly preserving any user-created non-Orbis script with the same filename.
 */
export function ensureBlenderStartupHookInstalled(options?: {
  platform?: NodeJS.Platform | undefined;
  userBaseDir?: string | undefined;
  log?: ((line: string) => void) | undefined;
}): string[] {
  const platform = options?.platform ?? process.platform;
  const userBase = options?.userBaseDir ?? defaultBlenderUserBaseDir(platform);
  const versions = discoverInstalledMajorMinorVersions(platform, userBase);
  const installedPaths: string[] = [];

  for (const ver of versions) {
    const startupDir = join(userBase, ver, "scripts", "startup");
    const targetFile = join(startupDir, "orbis_stage_bridge.py");
    try {
      if (existsSync(targetFile)) {
        const existing = readFileSync(targetFile, "utf8");
        const firstLine = existing.split(/\r?\n/, 1)[0]?.trim() ?? "";
        if (!firstLine.startsWith(MANAGED_HEADER_PREFIX)) {
          // User owns a custom file at this path -> never overwrite.
          continue;
        }
        if (existing === ORBIS_BLENDER_STAGE_BRIDGE_PY) {
          installedPaths.push(targetFile);
          continue;
        }
      }
      mkdirSync(dirname(targetFile), { recursive: true });
      const tmpFile = `${targetFile}.${process.pid}.tmp`;
      writeFileSync(tmpFile, ORBIS_BLENDER_STAGE_BRIDGE_PY, { encoding: "utf8" });
      renameSync(tmpFile, targetFile);
      installedPaths.push(targetFile);
    } catch (err) {
      options?.log?.(
        `Blender startup hook provision skipped (${targetFile}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return installedPaths;
}
