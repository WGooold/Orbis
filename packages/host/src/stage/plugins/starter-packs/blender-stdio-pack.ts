import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { StarterPackFileMap } from "./nle-declarative-packs.js";

/**
 * Standard external `stdio` plugin package for Blender 4.2+ / 5.x (`blender-studio`).
 *
 * Product Philosophy (ADR-0158):
 * - 100% genuine 3D productivity workstation for the user's OWN `.blend` projects on a phone/tablet.
 * - ZERO canned demo scenes, ZERO fake objects/cameras/lights, ZERO forced fullscreen hijack on startup.
 * - Solves why Blender is normally unusable on a touchscreen phone:
 *   1. Zero-MMB 3D Viewport Navigation (`Orbit | Pan | Dolly` 60Hz Gyro/Touch Pad + Numpad views + Frame Selected)
 *   2. Live two-way Mode (`Object | Edit | Sculpt | Pose`) & Shading (`Wire | Solid | Material | Rendered` + X-Ray/Overlays)
 *   3. Mode-adaptive precision decks:
 *      - Object/Pose: Outliner object cycling, Local View `/`, Axis-locked `Move | Rotate | Scale` 24-detent rotary wheel,
 *        and live context-sensitive inspector for the selected Camera, Light, Modifiers, and Geometry Nodes inputs.
 *      - Edit Mesh: `Vert | Edge | Face` selection + non-modal `bmesh` Extrude, Inset, Bevel, Subdivide, Delete, Select All + Axis/Normal rotary wheel.
 *      - Sculpt: Brush switcher + Blender 4.2/5.x `unified_paint_settings` Radius/Strength sliders + X Symmetry + Voxel Remesh.
 *   4. Full Blender Undo/Redo stack integration (`ed.undo_push`), 24-detent Timeline Dial, Insert Keyframe, Auto Keying, Save, and F12/Viewport Render.
 */

export const ORBIS_BLENDER_BRIDGE_MANAGED_MARKER = "# orbis-managed-blender-stage-bridge: v6";
const MANAGED_HEADER_PREFIX = "# orbis-managed-blender-stage-bridge:";
const VERSION_DIR_RE = /^(\d+)\.(\d+)$/;

export const ORBIS_BLENDER_STAGE_BRIDGE_PY = `${ORBIS_BLENDER_BRIDGE_MANAGED_MARKER}
# Auto-managed by Orbis Host for Native Mode (Stage) Blender 3D Mobile Workstation.
# Zero-Idle Tax: 1 daemon thread blocked in socket.accept() on 127.0.0.1:0, 0 bpy.app.timers when idle.
# Strict Non-Pollution: Never injects demo objects/scenes/cameras or forces workspace changes on startup.

from __future__ import annotations

import atexit
import json
import math
import os
import queue
import re
import secrets
import socket
import tempfile
import threading
import time
from pathlib import Path

import bmesh
import bpy
from mathutils import Euler, Matrix, Quaternion, Vector

HTTP_VERBS = (b"GET ", b"POST ", b"PUT ", b"DELETE ", b"HEAD ", b"OPTIONS ", b"CONNECT ", b"PATCH ")
SAFE_ID_RE = re.compile(r"[^A-Za-z0-9_.-]+")

MODE_LABELS = {
    "OBJECT": ("物体", "Object"),
    "EDIT": ("编辑", "Edit"),
    "SCULPT": ("雕刻", "Sculpt"),
    "POSE": ("姿态", "Pose"),
}

VIEW_PRESET_QUATS = {
    "FRONT": Euler((math.pi * 0.5, 0.0, 0.0), "XYZ").to_quaternion(),
    "RIGHT": Euler((math.pi * 0.5, 0.0, math.pi * 0.5), "XYZ").to_quaternion(),
    "TOP": Euler((0.0, 0.0, 0.0), "XYZ").to_quaternion(),
}


def _resolve_state_dir() -> Path:
    env_dir = os.environ.get("ORBIS_STATE_DIR", "").strip()
    if env_dir:
        return Path(env_dir)
    return Path.home() / ".orbis"


def _sanitize_id(raw: str) -> str:
    cleaned = SAFE_ID_RE.sub("_", raw).strip("_")
    return (cleaned or "item")[:28]


def _read_gn_input(mod, ident: str):
    if not ident:
        return False, None
    props = getattr(mod, "properties", None)
    inps = getattr(props, "inputs", None) if props is not None else None
    if inps is not None and hasattr(inps, ident):
        entry = getattr(inps, ident, None)
        if entry is not None and hasattr(entry, "value"):
            return True, entry.value
    try:
        if ident in mod:
            return True, mod[ident]
    except Exception:
        pass
    return False, None


def _write_gn_input(mod, ident: str, val) -> bool:
    if not ident:
        return False
    props = getattr(mod, "properties", None)
    inps = getattr(props, "inputs", None) if props is not None else None
    if inps is not None and hasattr(inps, ident):
        entry = getattr(inps, ident, None)
        if entry is not None and hasattr(entry, "value"):
            entry.value = val
            return True
    try:
        if ident in mod:
            mod[ident] = val
            return True
    except Exception:
        pass
    return False


class OrbisBlenderWorkstationBridge:
    def __init__(self) -> None:
        self.pid = os.getpid()
        self.token = secrets.token_hex(32)
        self.state_dir = _resolve_state_dir()
        self.endpoint_file = self.state_dir / f"blender-bridge-{self.pid}.json"
        self._cmd_queue: queue.Queue = queue.Queue()
        self._conn_lock = threading.Lock()
        self._timer_lock = threading.Lock()
        self._active_conn: socket.socket | None = None
        self._conn_epoch = 0
        self._timer_running = False
        self._timer_cb = self._drain_main_queue

        # Active Stage target window hint (prevents cross-window edits on multi-window setups)
        self._target_window_rect: dict | None = None
        self._target_dpi_scale: float = 100.0
        self._target_window_title: str = ""

        # Opt-in clean viewport restoration state (never forced on startup)
        self._saved_space_flags: dict[str, bool] | None = None
        self._owned_fullscreen_screen_name: str | None = None

        # Mobile cockpit local operator preferences (zero mutation to .blend data)
        self._nav_mode = "ORBIT"  # ORBIT | PAN | DOLLY
        self._nav_active = False
        self._nav_anchor: dict | None = None
        self._fallback_view = {
            "perspective": "PERSP",
            "location": Vector((0.0, 0.0, 0.0)),
            "distance": 8.0,
            "rotation": Euler((math.radians(65.0), 0.0, math.radians(35.0)), "XYZ").to_quaternion(),
        }

        self._transform_channel = "LOC"  # LOC | ROT | SCALE
        self._transform_axis = "X"       # X | Y | Z | ALL | NORMAL
        self._fine_mode = False

        self._pending_undo_label: str | None = None
        self._pending_undo_burst: str | None = None
        self._last_mut_ts = 0.0
        self._in_invoke = False
        self._slider_range_target: tuple[str, str] | None = None
        self._slider_ranges: dict[str, tuple[float, float, float]] = {}

        self._rendering = False
        self._last_surface_sig = ""
        self._last_pushed_state: dict = {}
        self._last_emit_ts = 0.0
        self._inspector_bindings: dict[str, tuple] = {}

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

    def _ensure_main_timer(self, check_registered: bool = False) -> None:
        if bpy.app.background:
            return
        with self._timer_lock:
            if self._timer_running and not check_registered:
                return
            try:
                if not check_registered or not bpy.app.timers.is_registered(self._timer_cb):
                    bpy.app.timers.register(self._timer_cb, first_interval=0.0, persistent=True)
                self._timer_running = True
            except Exception:
                pass

    def _enqueue_main(self, epoch: int, msg: dict, waiter) -> None:
        self._cmd_queue.put((epoch, msg, waiter))
        self._ensure_main_timer(check_registered=False)

    def _drain_main_queue(self):
        while True:
            try:
                epoch, msg, waiter = self._cmd_queue.get_nowait()
            except queue.Empty:
                break
            try:
                reply = self._execute_on_main(epoch, msg)
            except Exception as exc:
                reply = {"id": msg.get("id"), "ok": False, "error": str(exc)}
            if waiter is not None:
                done, box = waiter
                box["reply"] = reply
                done.set()

        if self._pending_undo_label is not None and (time.monotonic() - self._last_mut_ts) >= 0.32:
            self._flush_pending_undo()

        with self._timer_lock:
            with self._conn_lock:
                alive = self._active_conn is not None
            if not alive and self._cmd_queue.empty():
                self._timer_running = False
                stop_timer = True
            else:
                stop_timer = False
        if stop_timer:
            self._flush_pending_undo()
            return None
        return 0.016

    def on_file_loaded(self) -> None:
        self._saved_space_flags = None
        self._owned_fullscreen_screen_name = None
        self._nav_active = False
        self._nav_anchor = None
        self._pending_undo_label = None
        self._pending_undo_burst = None
        self._slider_range_target = None
        self._slider_ranges.clear()
        with self._conn_lock:
            has_conn = self._active_conn is not None
        if has_conn or not self._cmd_queue.empty():
            self._ensure_main_timer(check_registered=True)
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
        self._push_live_diff(min_interval=0.08)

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

    # ── Context, Multi-Window Target Isolation, Undo & Opt-In Clean Viewport Helpers ──

    def _resolve_target_window(self):
        wm = getattr(bpy.context, "window_manager", None)
        if wm is None:
            return None, False
        wins = list(getattr(wm, "windows", []))
        if len(wins) == 0:
            return None, False
        if len(wins) == 1:
            return wins[0], False

        rect = self._target_window_rect
        if isinstance(rect, dict):
            rx = float(rect.get("x", 0.0))
            rw = float(rect.get("width", 0.0))
            rh = float(rect.get("height", 0.0))
            dpi_s = max(0.5, min(4.0, float(self._target_dpi_scale or 100.0) / 100.0))
            scales = [1.0] if abs(dpi_s - 1.0) < 0.05 else [1.0, dpi_s]
            matches = []
            for w in wins:
                ww = float(getattr(w, "width", 0.0))
                wh = float(getattr(w, "height", 0.0))
                wx = float(getattr(w, "x", 0.0))
                if ww <= 0 or wh <= 0 or rw <= 0 or rh <= 0:
                    continue
                best_err = 999.0
                for s in scales:
                    tw, th, tx = rw * s, rh * s, rx * s
                    size_err = min(
                        abs(ww - tw) / max(1.0, tw) + abs(wh - th) / max(1.0, th),
                        abs(ww - th) / max(1.0, th) + abs(wh - tw) / max(1.0, tw),
                    )
                    x_err = abs(wx - tx) / max(200.0, tw)
                    best_err = min(best_err, size_err + x_err * 0.6)
                if best_err < 0.28:
                    matches.append((best_err, w))
            if len(matches) == 1:
                return matches[0][1], False
            if len(matches) >= 2:
                matches.sort(key=lambda pair: pair[0])
                if matches[1][0] - matches[0][0] > 0.08:
                    return matches[0][1], False

        ctx_win = getattr(bpy.context, "window", None)
        if ctx_win in wins:
            return ctx_win, False

        return None, True

    def _find_primary_view3d(self):
        win, ambiguous = self._resolve_target_window()
        if win is None or ambiguous:
            return None, None, None, None, None
        scr = getattr(win, "screen", None)
        if scr is None:
            return win, None, None, None, None
        best = (win, scr, None, None, None)
        best_pixels = -1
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

    def _effective_viewport_camera(self, scene, space):
        if space is not None and bool(getattr(space, "use_local_camera", False)):
            return getattr(space, "camera", None)
        return getattr(scene, "camera", None) if scene is not None else None

    def _active_scene_and_layer(self):
        win, ambiguous = self._resolve_target_window()
        if ambiguous:
            return None, None
        if win is not None and win.scene is not None:
            return win.scene, win.view_layer
        return bpy.context.scene, bpy.context.view_layer

    def _active_object(self):
        scene, vl = self._active_scene_and_layer()
        if scene is None:
            return None
        return vl.objects.active if vl is not None else getattr(bpy.context, "active_object", None)

    def _current_mode(self, obj) -> str:
        if obj is None:
            return "OBJECT"
        raw = str(getattr(obj, "mode", "OBJECT"))
        if raw.startswith("EDIT"):
            return "EDIT"
        if raw in ("SCULPT", "POSE"):
            return raw
        return "OBJECT"

    def _supported_modes_for(self, obj) -> list[str]:
        if obj is None:
            return ["OBJECT"]
        otype = getattr(obj, "type", "")
        if otype == "MESH":
            return ["OBJECT", "EDIT", "SCULPT"]
        if otype == "ARMATURE":
            return ["OBJECT", "EDIT", "POSE"]
        if otype in ("CURVE", "SURFACE", "META", "FONT", "LATTICE"):
            return ["OBJECT", "EDIT"]
        return ["OBJECT"]

    def _raw_undo_push(self, label: str) -> None:
        if bpy.app.background:
            return
        win, scr, area, reg, _space = self._find_primary_view3d()
        try:
            if win is not None and scr is not None and area is not None and reg is not None:
                with bpy.context.temp_override(window=win, screen=scr, area=area, region=reg):
                    bpy.ops.ed.undo_push(message=f"Orbis: {label}")
            else:
                bpy.ops.ed.undo_push(message=f"Orbis: {label}")
        except Exception:
            pass

    def _flush_pending_undo(self) -> None:
        label = self._pending_undo_label
        self._pending_undo_label = None
        self._pending_undo_burst = None
        if label is not None:
            self._raw_undo_push(label)

    def _prepare_undo(self, burst_key: str | None = None) -> None:
        if self._pending_undo_label is None:
            return
        now = time.monotonic()
        if burst_key is None or self._pending_undo_burst != burst_key or (now - self._last_mut_ts) >= 0.85:
            self._flush_pending_undo()

    def _commit_undo(self, label: str, burst_key: str | None = None) -> None:
        if burst_key is None:
            self._pending_undo_label = None
            self._pending_undo_burst = None
            self._raw_undo_push(label)
        else:
            self._pending_undo_label = label
            self._pending_undo_burst = burst_key
            self._last_mut_ts = time.monotonic()

    def _run_undo_or_redo(self, is_redo: bool) -> bool:
        self._flush_pending_undo()
        win, scr, area, reg, _space = self._find_primary_view3d()
        try:
            op = bpy.ops.ed.redo if is_redo else bpy.ops.ed.undo
            if win is not None and scr is not None and area is not None and reg is not None:
                with bpy.context.temp_override(window=win, screen=scr, area=area, region=reg):
                    res = op()
            else:
                res = op()
            self._slider_range_target = None
            self._slider_ranges.clear()
            return "FINISHED" in res
        except Exception:
            return False

    def _enter_clean_viewport(self) -> None:
        win, scr, area, reg, space = self._find_primary_view3d()
        if space is None or scr is None:
            return
        if self._saved_space_flags is None:
            self._saved_space_flags = {
                "show_region_toolbar": bool(getattr(space, "show_region_toolbar", True)),
                "show_region_ui": bool(getattr(space, "show_region_ui", True)),
            }
        space.show_region_toolbar = False
        space.show_region_ui = False
        if not bool(getattr(scr, "show_fullscreen", False)) and win is not None and area is not None and reg is not None:
            try:
                with bpy.context.temp_override(window=win, screen=scr, area=area, region=reg):
                    bpy.ops.screen.screen_full_area(use_hide_panels=False)
                if bool(getattr(win.screen, "show_fullscreen", False)):
                    self._owned_fullscreen_screen_name = win.screen.name
            except Exception:
                pass

    def _restore_clean_viewport(self) -> None:
        win, scr, area, reg, space = self._find_primary_view3d()
        if (
            self._owned_fullscreen_screen_name is not None
            and win is not None
            and scr is not None
            and area is not None
            and reg is not None
            and bool(getattr(scr, "show_fullscreen", False))
            and scr.name == self._owned_fullscreen_screen_name
        ):
            try:
                with bpy.context.temp_override(window=win, screen=scr, area=area, region=reg):
                    bpy.ops.screen.screen_full_area(use_hide_panels=False)
            except Exception:
                pass
        self._owned_fullscreen_screen_name = None
        _w2, _s2, _a2, _r2, space2 = self._find_primary_view3d()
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
        return self._saved_space_flags is not None or self._owned_fullscreen_screen_name is not None

    # ── Dynamic Inspector Discovery for Active User Object ──

    def _stable_slider_range(
        self,
        scene_name: str,
        obj_name: str,
        cid: str,
        cur_val: float,
        compute_fn,
    ) -> tuple[float, float, float]:
        target_key = (scene_name, obj_name)
        if self._slider_range_target != target_key:
            self._slider_range_target = target_key
            self._slider_ranges.clear()
        cached = self._slider_ranges.get(cid)
        if cached is not None:
            lo, hi, step = cached
            if self._in_invoke or (lo <= cur_val <= hi):
                return cached
        computed = compute_fn()
        self._slider_ranges[cid] = computed
        return computed

    def _discover_inspector_controls(self, obj, space) -> tuple[list[dict], dict[str, tuple], dict]:
        controls: list[dict] = []
        bindings: dict[str, tuple] = {}
        values: dict = {}
        if obj is None:
            return controls, bindings, values
        scene, _vl = self._active_scene_and_layer()
        scene_name = scene.name if scene is not None else "Scene"

        otype = getattr(obj, "type", "")
        if otype == "CAMERA" and getattr(obj, "data", None) is not None:
            cam_data = obj.data
            lens = float(getattr(cam_data, "lens", 50.0))
            lo_l, hi_l, st_l = self._stable_slider_range(
                scene_name,
                obj.name,
                "insp_cam_lens",
                lens,
                lambda: (12.0, max(200.0, round(lens + 20.0)), 1.0),
            )
            controls.append({
                "kind": "slider",
                "id": "insp_cam_lens",
                "label": "焦距",
                "labelEn": "Lens",
                "icon": "camera.fill",
                "min": lo_l,
                "max": hi_l,
                "step": st_l,
                "unit": "mm",
                "precision": 0,
            })
            bindings["insp_cam_lens"] = ("cam_lens", obj.name)
            values["insp_cam_lens"] = round(max(lo_l, min(hi_l, lens)))

            dof = getattr(cam_data, "dof", None)
            if dof is not None:
                controls.append({
                    "kind": "button",
                    "id": "insp_cam_dof",
                    "label": "景深",
                    "labelEn": "DOF",
                    "icon": "camera.aperture",
                    "behavior": "toggle",
                })
                bindings["insp_cam_dof"] = ("cam_dof", obj.name)
                values["insp_cam_dof"] = bool(getattr(dof, "use_dof", False))

                fstop = float(getattr(dof, "aperture_fstop", 2.8))
                controls.append({
                    "kind": "slider",
                    "id": "insp_cam_fstop",
                    "label": "光圈",
                    "labelEn": "f-stop",
                    "icon": "camera.aperture",
                    "min": 0.8,
                    "max": 22.0,
                    "step": 0.1,
                    "unit": "f",
                    "precision": 1,
                })
                bindings["insp_cam_fstop"] = ("cam_fstop", obj.name)
                values["insp_cam_fstop"] = round(max(0.8, min(22.0, fstop)), 1)

            controls.append({
                "kind": "button",
                "id": "insp_lock_cam",
                "label": "锁相机",
                "labelEn": "Lock",
                "icon": "link",
                "behavior": "toggle",
            })
            bindings["insp_lock_cam"] = ("lock_cam", obj.name)
            values["insp_lock_cam"] = bool(getattr(space, "lock_camera", False)) if space is not None else False
            return controls, bindings, values

        if otype == "LIGHT" and getattr(obj, "data", None) is not None:
            ldata = obj.data
            energy = float(getattr(ldata, "energy", 10.0))
            lo_e, hi_e, st_e = self._stable_slider_range(
                scene_name,
                obj.name,
                "insp_light_energy",
                energy,
                lambda: (
                    0.0,
                    max(500.0, round(energy * 2.5, -1)),
                    max(1.0, round(max(500.0, round(energy * 2.5, -1)) / 200.0)),
                ),
            )
            controls.append({
                "kind": "slider",
                "id": "insp_light_energy",
                "label": "功率",
                "labelEn": "Power",
                "icon": "sun.max.fill",
                "min": lo_e,
                "max": hi_e,
                "step": st_e,
                "unit": "W",
                "precision": 0,
            })
            bindings["insp_light_energy"] = ("light_energy", obj.name)
            values["insp_light_energy"] = round(max(lo_e, min(hi_e, energy)))

            for size_attr in ("size", "shadow_soft_size"):
                if hasattr(ldata, size_attr):
                    cur_sz = float(getattr(ldata, size_attr, 0.25))
                    lo_s, hi_s, st_s = self._stable_slider_range(
                        scene_name,
                        obj.name,
                        "insp_light_size",
                        cur_sz,
                        lambda sz=cur_sz: (0.01, max(10.0, round(sz * 2.0, 1)), 0.05),
                    )
                    controls.append({
                        "kind": "slider",
                        "id": "insp_light_size",
                        "label": "尺寸",
                        "labelEn": "Size",
                        "icon": "circle.dashed",
                        "min": lo_s,
                        "max": hi_s,
                        "step": st_s,
                        "unit": "m",
                        "precision": 2,
                    })
                    bindings["insp_light_size"] = ("light_attr", obj.name, size_attr)
                    values["insp_light_size"] = round(max(lo_s, min(hi_s, cur_sz)), 2)
                    break
            return controls, bindings, values

        # Real Modifiers & Geometry Nodes on user's active object (strict per-tab budget: <= 2 sliders, <= 2 toggle buttons)
        slider_count = 0
        button_count = 0
        mods = getattr(obj, "modifiers", [])
        for idx, mod in enumerate(mods):
            if slider_count >= 2 and button_count >= 2:
                break
            mtype = getattr(mod, "type", "")
            mname = mod.name[:10]
            if mtype == "SUBSURF" and slider_count < 2:
                cid = f"mod.{idx}.levels"
                cur = int(getattr(mod, "levels", 1))
                controls.append({
                    "kind": "slider",
                    "id": cid,
                    "label": f"{mname}·细分",
                    "labelEn": f"{mname}·Levels",
                    "icon": "slider.horizontal.3",
                    "min": 0,
                    "max": 6,
                    "step": 1,
                    "precision": 0,
                })
                bindings[cid] = ("mod_prop", obj.name, mod.name, "levels", int)
                values[cid] = max(0, min(6, cur))
                slider_count += 1
            elif mtype == "BEVEL" and slider_count < 2:
                cid_w = f"mod.{idx}.width"
                cur_w = float(getattr(mod, "width", 0.05))
                lo_w, hi_w, st_w = self._stable_slider_range(
                    scene_name,
                    obj.name,
                    cid_w,
                    cur_w,
                    lambda cw=cur_w: (0.0, max(0.5, round(cw * 3.0, 2)), 0.01),
                )
                controls.append({
                    "kind": "slider",
                    "id": cid_w,
                    "label": f"{mname}·宽度",
                    "labelEn": f"{mname}·Width",
                    "icon": "slider.horizontal.3",
                    "min": lo_w,
                    "max": hi_w,
                    "step": st_w,
                    "precision": 2,
                })
                bindings[cid_w] = ("mod_prop", obj.name, mod.name, "width", float)
                values[cid_w] = round(max(lo_w, min(hi_w, cur_w)), 2)
                slider_count += 1
                if slider_count < 2:
                    cid_s = f"mod.{idx}.segments"
                    cur_s = int(getattr(mod, "segments", 1))
                    controls.append({
                        "kind": "slider",
                        "id": cid_s,
                        "label": f"{mname}·段数",
                        "labelEn": f"{mname}·Segs",
                        "icon": "slider.horizontal.3",
                        "min": 1,
                        "max": 16,
                        "step": 1,
                        "precision": 0,
                    })
                    bindings[cid_s] = ("mod_prop", obj.name, mod.name, "segments", int)
                    values[cid_s] = max(1, min(16, cur_s))
                    slider_count += 1
            elif mtype == "ARRAY" and slider_count < 2:
                cid = f"mod.{idx}.count"
                cur = int(getattr(mod, "count", 2))
                lo_c, hi_c, st_c = self._stable_slider_range(
                    scene_name,
                    obj.name,
                    cid,
                    float(cur),
                    lambda cc=cur: (1.0, float(max(24, cc * 2)), 1.0),
                )
                controls.append({
                    "kind": "slider",
                    "id": cid,
                    "label": f"{mname}·数量",
                    "labelEn": f"{mname}·Count",
                    "icon": "slider.horizontal.3",
                    "min": int(lo_c),
                    "max": int(hi_c),
                    "step": int(st_c),
                    "precision": 0,
                })
                bindings[cid] = ("mod_prop", obj.name, mod.name, "count", int)
                values[cid] = max(int(lo_c), min(int(hi_c), cur))
                slider_count += 1
            elif mtype == "SOLIDIFY" and slider_count < 2:
                cid = f"mod.{idx}.thickness"
                cur = float(getattr(mod, "thickness", 0.02))
                lo_t, hi_t, st_t = self._stable_slider_range(
                    scene_name,
                    obj.name,
                    cid,
                    cur,
                    lambda ct=cur: (
                        -max(0.5, round(abs(ct) * 3.0, 2)),
                        max(0.5, round(abs(ct) * 3.0, 2)),
                        0.01,
                    ),
                )
                controls.append({
                    "kind": "slider",
                    "id": cid,
                    "label": f"{mname}·厚度",
                    "labelEn": f"{mname}·Thick",
                    "icon": "slider.horizontal.3",
                    "min": lo_t,
                    "max": hi_t,
                    "step": st_t,
                    "precision": 2,
                })
                bindings[cid] = ("mod_prop", obj.name, mod.name, "thickness", float)
                values[cid] = round(max(lo_t, min(hi_t, cur)), 2)
                slider_count += 1
            elif mtype == "NODES" and getattr(mod, "node_group", None) is not None:
                iface = getattr(mod.node_group, "interface", None)
                items = getattr(iface, "items_tree", []) if iface is not None else []
                for s_idx, item in enumerate(items):
                    if slider_count >= 2 and button_count >= 2:
                        break
                    if getattr(item, "item_type", "") != "SOCKET" or getattr(item, "in_out", "") != "INPUT":
                        continue
                    ident = getattr(item, "identifier", "")
                    sname = (getattr(item, "name", "") or ident)[:12]
                    stype = str(getattr(item, "socket_type", ""))
                    ok_gn, raw_val = _read_gn_input(mod, ident)
                    if not ok_gn:
                        continue
                    safe_ident = _sanitize_id(ident)
                    cid = f"gn.{idx}.{safe_ident}"
                    if cid in bindings:
                        cid = f"gn.{idx}.{s_idx}.{safe_ident[:20]}"
                    if stype == "NodeSocketBool" or isinstance(raw_val, bool):
                        if button_count >= 2:
                            continue
                        controls.append({
                            "kind": "button",
                            "id": cid,
                            "label": sname[:8],
                            "labelEn": sname[:10],
                            "behavior": "toggle",
                        })
                        bindings[cid] = ("gn_input", obj.name, mod.name, ident, bool)
                        values[cid] = bool(raw_val)
                        button_count += 1
                    elif (stype.startswith("NodeSocketInt") or stype.startswith("NodeSocketFloat")) and isinstance(raw_val, (int, float)):
                        if slider_count >= 2:
                            continue
                        is_int = stype.startswith("NodeSocketInt")
                        cur_f = float(raw_val)

                        def _compute_gn_range(it=item, cf=cur_f, ii=is_int):
                            lo = float(getattr(it, "min_value", -100.0))
                            hi = float(getattr(it, "max_value", 100.0))
                            if not math.isfinite(lo) or lo < -1e4:
                                lo = min(0.0, round(cf - max(10.0, abs(cf) * 2.0), 1))
                            if not math.isfinite(hi) or hi > 1e4 or hi <= lo:
                                hi = max(lo + 10.0, round(cf + max(10.0, abs(cf) * 2.0), 1))
                            lo_r = round(lo, 2)
                            hi_r = max(round(lo_r + (1.0 if ii else 0.1), 2), round(hi, 2))
                            step = 1.0 if ii else round(max(0.01, (hi_r - lo_r) / 200.0), 2)
                            return (lo_r, hi_r, step)

                        lo_r, hi_r, step = self._stable_slider_range(
                            scene_name,
                            obj.name,
                            cid,
                            cur_f,
                            _compute_gn_range,
                        )
                        controls.append({
                            "kind": "slider",
                            "id": cid,
                            "label": f"{mname}·{sname}",
                            "labelEn": f"{mname}·{sname}",
                            "icon": "slider.horizontal.3",
                            "min": lo_r,
                            "max": hi_r,
                            "step": step,
                            "precision": 0 if is_int else 2,
                        })
                        bindings[cid] = ("gn_input", obj.name, mod.name, ident, int if is_int else float)
                        clamped = max(lo_r, min(hi_r, cur_f))
                        values[cid] = int(round(clamped)) if is_int else round(clamped, 2)
                        slider_count += 1

        return controls, bindings, values

    def _surface_signature(self) -> str:
        scene, _vl = self._active_scene_and_layer()
        _w, _s, _a, _r, space = self._find_primary_view3d()
        obj = self._active_object()
        mode = self._current_mode(obj)
        scene_key = scene.name if scene is not None else "ambiguous"
        obj_key = f"{obj.name}:{obj.type}" if obj is not None else "none"
        ctrls, _b, _v = self._discover_inspector_controls(obj, space) if (scene is not None and mode in ("OBJECT", "POSE")) else ([], {}, {})
        insp_sig = ",".join(f"{c['id']}:{c.get('min','')}:{c.get('max','')}" for c in ctrls)
        return f"{scene_key}#{obj_key}#{mode}#{insp_sig}"

    def build_surface(self) -> dict:
        _w, _s, _a, _r, space = self._find_primary_view3d()
        obj = self._active_object()
        mode = self._current_mode(obj)
        modes = self._supported_modes_for(obj)
        is_mesh = getattr(obj, "type", "") == "MESH"

        # Tab 1: 3D Viewport Navigation (1 Hero IMU/Touch Pad + 1 row of 3 actions)
        viewport_section = {
            "id": "viewport_nav",
            "title": "视口",
            "titleEn": "View",
            "controls": [
                {
                    "kind": "segmented",
                    "id": "nav_mode",
                    "label": "导航",
                    "labelEn": "Nav",
                    "options": [
                        {"id": "ORBIT", "label": "环绕", "labelEn": "Orbit"},
                        {"id": "PAN", "label": "平移", "labelEn": "Pan"},
                        {"id": "DOLLY", "label": "推拉", "labelEn": "Dolly"},
                    ],
                },
                {
                    "kind": "imu",
                    "id": "viewport_nav_pad",
                    "label": "3D 视口",
                    "labelEn": "3D View",
                    "icon": "move.3d",
                    "tone": "accent",
                    "wide": True,
                },
                {
                    "kind": "segmented",
                    "id": "view_preset",
                    "label": "视角",
                    "labelEn": "View",
                    "options": [
                        {"id": "PERSP", "label": "透视", "labelEn": "Persp"},
                        {"id": "FRONT", "label": "正视", "labelEn": "Front"},
                        {"id": "RIGHT", "label": "右视", "labelEn": "Right"},
                        {"id": "TOP", "label": "顶视", "labelEn": "Top"},
                        {"id": "ORTHO", "label": "正交", "labelEn": "Ortho"},
                    ],
                },
                {
                    "kind": "button",
                    "id": "frame_selected",
                    "label": "聚焦",
                    "labelEn": "Frame",
                    "icon": "scope",
                    "behavior": "tap",
                    "tone": "accent",
                },
                {
                    "kind": "button",
                    "id": "camera_view_toggle",
                    "label": "相机",
                    "labelEn": "Cam",
                    "icon": "video.fill",
                    "behavior": "toggle",
                },
                {
                    "kind": "button",
                    "id": "clean_viewport",
                    "label": "净空",
                    "labelEn": "Clean",
                    "icon": "arrow.up.left.and.arrow.down.right",
                    "behavior": "toggle",
                },
            ],
        }

        # Tab 2: Axis-Locked Transform & Selection (1 Hero Rotary Wheel + 1 row of <= 4 actions)
        edit_mesh_axis = mode == "EDIT" and is_mesh
        transform_buttons = (
            [
                {
                    "kind": "button",
                    "id": "mesh_select_all",
                    "label": "全选",
                    "labelEn": "All",
                    "icon": "eye.fill",
                    "behavior": "tap",
                },
                {
                    "kind": "button",
                    "id": "fine_mode",
                    "label": "精调",
                    "labelEn": "Fine",
                    "icon": "dial.low.fill",
                    "behavior": "toggle",
                },
            ]
            if edit_mesh_axis
            else [
                {
                    "kind": "button",
                    "id": "select_prev_obj",
                    "label": "上个",
                    "labelEn": "Prev",
                    "icon": "backward.end.fill",
                    "behavior": "tap",
                },
                {
                    "kind": "button",
                    "id": "select_next_obj",
                    "label": "下个",
                    "labelEn": "Next",
                    "icon": "forward.end.fill",
                    "behavior": "tap",
                },
                {
                    "kind": "button",
                    "id": "local_view_toggle",
                    "label": "独显",
                    "labelEn": "Solo",
                    "icon": "eye.fill",
                    "behavior": "toggle",
                },
                {
                    "kind": "button",
                    "id": "fine_mode",
                    "label": "精调",
                    "labelEn": "Fine",
                    "icon": "dial.low.fill",
                    "behavior": "toggle",
                },
            ]
        )
        transform_section = {
            "id": "transform_deck",
            "title": "变换",
            "titleEn": "Xform",
            "controls": [
                {
                    "kind": "segmented",
                    "id": "transform_channel",
                    "label": "通道",
                    "labelEn": "Xform",
                    "options": [
                        {"id": "LOC", "label": "移动", "labelEn": "Move"},
                        {"id": "ROT", "label": "旋转", "labelEn": "Rot"},
                        {"id": "SCALE", "label": "缩放", "labelEn": "Scale"},
                    ],
                },
                {
                    "kind": "segmented",
                    "id": "transform_axis",
                    "label": "轴向",
                    "labelEn": "Axis",
                    "options": [
                        {"id": "X", "label": "X", "labelEn": "X"},
                        {"id": "Y", "label": "Y", "labelEn": "Y"},
                        {"id": "Z", "label": "Z", "labelEn": "Z"},
                        (
                            {"id": "NORMAL", "label": "法向", "labelEn": "Norm"}
                            if edit_mesh_axis
                            else {"id": "ALL", "label": "全轴", "labelEn": "XYZ"}
                        ),
                    ],
                },
                {
                    "kind": "dial",
                    "id": "transform_dial",
                    "label": "变换",
                    "labelEn": "Xform",
                    "shuttle": False,
                },
                *transform_buttons,
            ],
        }

        # Tab 3: Mode, Shading & Context Tools (stable section ID 'context_deck' across modes)
        mode_selector = (
            [
                {
                    "kind": "segmented",
                    "id": "object_mode",
                    "label": "模式",
                    "labelEn": "Mode",
                    "options": [
                        {
                            "id": m,
                            "label": MODE_LABELS[m][0],
                            "labelEn": MODE_LABELS[m][1],
                        }
                        for m in modes
                    ],
                }
            ]
            if len(modes) >= 2
            else []
        )
        shading_selector = {
            "kind": "segmented",
            "id": "shading_mode",
            "label": "着色",
            "labelEn": "Shade",
            "options": [
                {"id": "WIREFRAME", "label": "线框", "labelEn": "Wire"},
                {"id": "SOLID", "label": "实体", "labelEn": "Solid"},
                {"id": "MATERIAL", "label": "材质", "labelEn": "Mat"},
                {"id": "RENDERED", "label": "渲染", "labelEn": "Rndr"},
            ],
        }

        if mode == "EDIT" and is_mesh:
            self._inspector_bindings = {}
            context_controls: list[dict] = [
                *mode_selector,
                {
                    "kind": "segmented",
                    "id": "edit_select_mode",
                    "label": "元素",
                    "labelEn": "Elem",
                    "options": [
                        {"id": "VERT", "label": "点", "labelEn": "Vert"},
                        {"id": "EDGE", "label": "边", "labelEn": "Edge"},
                        {"id": "FACE", "label": "面", "labelEn": "Face"},
                    ],
                },
                shading_selector,
                {
                    "kind": "button",
                    "id": "mesh_extrude",
                    "label": "挤出",
                    "labelEn": "Extrude",
                    "icon": "arrow.up.left.and.arrow.down.right",
                    "behavior": "tap",
                    "tone": "accent",
                },
                {
                    "kind": "button",
                    "id": "mesh_inset",
                    "label": "内插",
                    "labelEn": "Inset",
                    "icon": "scope",
                    "behavior": "tap",
                },
                {
                    "kind": "button",
                    "id": "mesh_bevel",
                    "label": "倒角",
                    "labelEn": "Bevel",
                    "icon": "dial.medium.fill",
                    "behavior": "tap",
                },
                {
                    "kind": "button",
                    "id": "mesh_delete",
                    "label": "删除",
                    "labelEn": "Delete",
                    "icon": "delete.left",
                    "behavior": "tap",
                    "tone": "danger",
                },
            ]
        elif mode == "SCULPT":
            self._inspector_bindings = {}
            context_controls = [
                *mode_selector,
                {
                    "kind": "segmented",
                    "id": "sculpt_brush",
                    "label": "笔刷",
                    "labelEn": "Brush",
                    "options": [
                        {"id": "DRAW", "label": "绘制", "labelEn": "Draw"},
                        {"id": "CLAY_STRIPS", "label": "黏土", "labelEn": "Clay"},
                        {"id": "CREASE", "label": "折痕", "labelEn": "Crease"},
                        {"id": "GRAB", "label": "抓移", "labelEn": "Grab"},
                        {"id": "SMOOTH", "label": "平滑", "labelEn": "Smooth"},
                    ],
                },
                {
                    "kind": "slider",
                    "id": "sculpt_radius",
                    "label": "半径",
                    "labelEn": "Radius",
                    "icon": "paintbrush.pointed.fill",
                    "min": 4,
                    "max": 300,
                    "step": 2,
                    "unit": "px",
                    "precision": 0,
                },
                {
                    "kind": "slider",
                    "id": "sculpt_strength",
                    "label": "力度",
                    "labelEn": "Strength",
                    "icon": "paintbrush.fill",
                    "min": 0.05,
                    "max": 1.0,
                    "step": 0.05,
                    "precision": 2,
                },
                {
                    "kind": "button",
                    "id": "sculpt_sym_x",
                    "label": "对称",
                    "labelEn": "Sym X",
                    "icon": "link",
                    "behavior": "toggle",
                },
                {
                    "kind": "button",
                    "id": "sculpt_remesh",
                    "label": "重构",
                    "labelEn": "Remesh",
                    "icon": "cube.fill",
                    "behavior": "tap",
                },
            ]
        else:
            insp_ctrls, insp_bindings, _insp_vals = (
                self._discover_inspector_controls(obj, space)
                if mode in ("OBJECT", "POSE")
                else ([], {}, {})
            )
            self._inspector_bindings = insp_bindings
            context_controls = [
                *mode_selector,
                shading_selector,
                *insp_ctrls,
                {
                    "kind": "button",
                    "id": "xray_toggle",
                    "label": "透显",
                    "labelEn": "X-Ray",
                    "icon": "eye",
                    "behavior": "toggle",
                },
                {
                    "kind": "button",
                    "id": "overlays_toggle",
                    "label": "辅助层",
                    "labelEn": "Overlay",
                    "icon": "circle.lefthalf.filled",
                    "behavior": "toggle",
                },
            ]

        context_section = {
            "id": "context_deck",
            "title": "模式",
            "titleEn": "Mode",
            "controls": context_controls,
        }

        # Tab 4: Timeline & Output (1 Hero Timeline Wheel + 1 row of 4 actions)
        timeline_section = {
            "id": "timeline_delivery",
            "title": "动画",
            "titleEn": "Anim",
            "controls": [
                {
                    "kind": "dial",
                    "id": "timeline_dial",
                    "label": "帧",
                    "labelEn": "Frame",
                    "shuttle": True,
                    "stepLabel": "1f",
                    "stepLabelEn": "1f",
                },
                {
                    "kind": "button",
                    "id": "insert_keyframe",
                    "label": "关键帧",
                    "labelEn": "Key",
                    "icon": "diamond.fill",
                    "behavior": "tap",
                    "tone": "accent",
                },
                {
                    "kind": "button",
                    "id": "auto_key_toggle",
                    "label": "自动帧",
                    "labelEn": "Auto",
                    "icon": "record.circle",
                    "behavior": "toggle",
                    "tone": "danger",
                },
                {
                    "kind": "button",
                    "id": "save_blend",
                    "label": "保存",
                    "labelEn": "Save",
                    "icon": "square.and.arrow.down",
                    "behavior": "tap",
                },
                {
                    "kind": "button",
                    "id": "render_still",
                    "label": "渲染",
                    "labelEn": "Render",
                    "icon": "camera.shutter.button.fill",
                    "behavior": "tap",
                    "tone": "accent",
                },
            ],
        }

        supports_transform_tab = mode in ("OBJECT", "POSE") or edit_mesh_axis
        sections: list[dict] = [
            viewport_section,
            *([transform_section] if supports_transform_tab else []),
            context_section,
            timeline_section,
        ]

        self._last_surface_sig = self._surface_signature()
        return {
            "pluginId": "blender-studio",
            "title": "Blender",
            "titleEn": "Blender",
            "shortTitle": "Blender",
            "shortTitleEn": "Blender",
            "icon": "cube.transparent.fill",
            "status": {
                "id": "workspace_status",
                "actionId": "undo_action",
                "actionLabel": "撤销",
                "actionLabelEn": "Undo",
                "actionIcon": "arrow.uturn.backward",
            },
            "pinnedIds": ["frame_selected", "insert_keyframe", "clean_viewport", "render_still"],
            "sections": sections,
        }

    # ── Live State Collection ──

    def _detect_view_preset(self, r3d) -> str:
        persp = getattr(r3d, "view_perspective", self._fallback_view["perspective"]) if r3d is not None else self._fallback_view["perspective"]
        q = getattr(r3d, "view_rotation", self._fallback_view["rotation"]) if r3d is not None else self._fallback_view["rotation"]
        for key, ref_q in VIEW_PRESET_QUATS.items():
            if abs(q.dot(ref_q)) > 0.9992:
                return key
        return "ORTHO" if persp == "ORTHO" else "PERSP"

    def _effective_axis(self, mode: str) -> str:
        if mode == "EDIT":
            return "NORMAL" if self._transform_axis == "ALL" else self._transform_axis
        return "Z" if self._transform_axis == "NORMAL" else self._transform_axis

    def _resolve_pose_bone(self, obj):
        if obj is None or getattr(obj, "pose", None) is None:
            return None
        pbone = getattr(bpy.context, "active_pose_bone", None)
        if pbone is not None:
            return pbone
        arm_bones = getattr(getattr(obj, "data", None), "bones", None)
        act_b = getattr(arm_bones, "active", None) if arm_bones is not None else None
        if act_b is not None and bool(getattr(act_b, "select", False)):
            return obj.pose.bones.get(act_b.name)
        return None

    def _target_euler_for_readout(self, target) -> Euler:
        rmode = str(getattr(target, "rotation_mode", "XYZ"))
        if rmode == "QUATERNION":
            return target.rotation_quaternion.to_euler("XYZ")
        if rmode == "AXIS_ANGLE":
            aa = target.rotation_axis_angle
            v = Vector((float(aa[1]), float(aa[2]), float(aa[3])))
            q = Quaternion(v.normalized() if v.length > 1e-6 else Vector((0.0, 0.0, 1.0)), float(aa[0]))
            return q.to_euler("XYZ")
        return target.rotation_euler

    def _format_transform_readout(self, obj, mode: str) -> str:
        axis = self._effective_axis(mode)
        if obj is None:
            return "--"
        if mode == "EDIT":
            return f"{axis} 精修" if getattr(obj, "type", "") == "MESH" else "--"
        target = obj
        if mode == "POSE":
            active_bone = self._resolve_pose_bone(obj)
            if active_bone is None:
                return "未选骨骼"
            target = active_bone
        idx = {"X": 0, "Y": 1, "Z": 2}.get(axis, 0)
        if self._transform_channel == "LOC":
            v = float(target.location[idx])
            return f"{axis if axis != 'ALL' else 'XYZ'} {v:+.2f}m"
        if self._transform_channel == "ROT":
            eul = self._target_euler_for_readout(target)
            deg = math.degrees(float(eul[idx]))
            return f"{axis if axis != 'ALL' else 'XYZ'} {deg:+.1f}°"
        v = float(target.scale[idx])
        return f"{axis if axis != 'ALL' else 'XYZ'} {v:+.2f}x"

    def collect_state(self) -> dict:
        scene, _vl = self._active_scene_and_layer()
        _win, scr, _area, _reg, space = self._find_primary_view3d()
        r3d = getattr(space, "region_3d", None) if space is not None else None
        obj = self._active_object()
        mode = self._current_mode(obj)

        raw_blend = Path(bpy.data.filepath).name if bpy.data.filepath else ""
        blend_name = (raw_blend[:36] if raw_blend else "未命名.blend")
        blend_en = (raw_blend[:36] if raw_blend else "Untitled.blend")
        dirty_mark = "*" if bpy.data.is_dirty else ""

        if scene is None:
            status_zh = f"{blend_name}{dirty_mark} · 多窗口未唯一对应 Stage 视口"[:156]
            status_en = f"{blend_en}{dirty_mark} · Multiple Blender windows (ambiguous target)"[:156]
            auto_key = False
            f_cur = 1
            tone = "warning"
        else:
            short_obj = obj.name[:32] if obj is not None else ""
            obj_summary = f"{short_obj} [{MODE_LABELS.get(mode, ('物体', 'Object'))[0]}]" if obj is not None else "未选中物体"
            auto_key = bool(getattr(scene.tool_settings, "use_keyframe_insert_auto", False))
            ak_tag = " · ●自动录帧" if auto_key else ""
            status_zh = f"{blend_name}{dirty_mark} · {obj_summary} · F{scene.frame_current}/{scene.frame_end}{ak_tag}"[:156]

            obj_en = f"{short_obj} [{MODE_LABELS.get(mode, ('物体', 'Object'))[1]}]" if obj is not None else "No Active Object"
            ak_en = " · ●AutoKey" if auto_key else ""
            status_en = f"{blend_en}{dirty_mark} · {obj_en} · F{scene.frame_current}/{scene.frame_end}{ak_en}"[:156]
            f_cur = scene.frame_current
            tone = "live" if auto_key else "neutral"

        persp = getattr(r3d, "view_perspective", self._fallback_view["perspective"]) if r3d is not None else self._fallback_view["perspective"]
        shading_type = str(getattr(space.shading, "type", "SOLID")) if space is not None else "SOLID"
        show_xray = bool(getattr(space.shading, "show_xray", False)) if space is not None else False
        show_overlays = bool(getattr(space.overlay, "show_overlays", True)) if space is not None else True
        in_local_view = bool(getattr(space, "local_view", None) is not None) if space is not None else False
        is_playing = bool(getattr(scr, "is_animation_playing", False)) if scr is not None else False

        eff_axis = self._effective_axis(mode)

        st: dict = {
            "workspace_status": {
                "text": status_zh,
                "textEn": status_en,
                "tone": tone,
            },
            "nav_mode": self._nav_mode,
            "viewport_nav_pad": self._nav_active,
            "view_preset": self._detect_view_preset(r3d),
            "camera_view_toggle": persp == "CAMERA",
            "clean_viewport": self._is_clean_viewport_active(),
            "object_mode": mode,
            "shading_mode": shading_type if shading_type in ("WIREFRAME", "SOLID", "MATERIAL", "RENDERED") else "SOLID",
            "xray_toggle": show_xray,
            "overlays_toggle": show_overlays,
            "transform_channel": self._transform_channel,
            "transform_axis": eff_axis,
            "transform_dial": self._format_transform_readout(obj, mode),
            "fine_mode": self._fine_mode,
            "local_view_toggle": in_local_view,
            "timeline_dial": "▶" if is_playing else f"F{f_cur}",
            "auto_key_toggle": auto_key,
            "render_still": self._rendering,
        }

        if scene is not None:
            if mode == "EDIT" and getattr(obj, "type", "") == "MESH":
                msm = tuple(getattr(scene.tool_settings, "mesh_select_mode", (True, False, False)))
                st["edit_select_mode"] = "FACE" if (len(msm) > 2 and msm[2]) else ("EDGE" if (len(msm) > 1 and msm[1]) else "VERT")
            elif mode == "SCULPT":
                b_id, b_size, b_str, sym_x = self._read_sculpt_state(scene, obj)
                st["sculpt_brush"] = b_id
                st["sculpt_radius"] = b_size
                st["sculpt_strength"] = b_str
                st["sculpt_sym_x"] = sym_x
            else:
                _c, _b, insp_vals = self._discover_inspector_controls(obj, space)
                st.update(insp_vals)

        return st

    # ── 3D Viewport Navigation (Zero Fake Cameras!) ──

    def _begin_viewport_nav(self, scene, space) -> None:
        r3d = getattr(space, "region_3d", None) if space is not None else None
        persp = getattr(r3d, "view_perspective", self._fallback_view["perspective"]) if r3d is not None else self._fallback_view["perspective"]
        lock_cam = bool(getattr(space, "lock_camera", False)) if space is not None else False
        eff_cam = self._effective_viewport_camera(scene, space)
        cam = eff_cam if (persp == "CAMERA" and lock_cam and eff_cam is not None) else None

        if cam is not None:
            obj = self._active_object()
            piv = obj.matrix_world.translation.copy() if (obj is not None and obj is not cam) else (
                r3d.view_location.copy() if r3d is not None else Vector((0.0, 0.0, 0.0))
            )
            cam_mw = cam.matrix_world.copy()
            dist = max(0.35, (cam_mw.translation - piv).length)
            self._nav_anchor = {
                "kind": "camera",
                "cam_name": cam.name,
                "pivot": piv,
                "dist": dist,
                "cam_mw": cam_mw,
                "moved": False,
            }
        else:
            rot = r3d.view_rotation.copy() if r3d is not None else self._fallback_view["rotation"].copy()
            loc = r3d.view_location.copy() if r3d is not None else self._fallback_view["location"].copy()
            dist = max(0.05, float(r3d.view_distance)) if r3d is not None else float(self._fallback_view["distance"])
            self._nav_anchor = {
                "kind": "r3d",
                "rot": rot,
                "loc": loc,
                "dist": dist,
            }
        self._nav_active = True

    def _update_viewport_nav(self, scene, space, pitch_deg: float, yaw_deg: float) -> None:
        if not self._nav_active or self._nav_anchor is None:
            self._begin_viewport_nav(scene, space)
        anchor = self._nav_anchor
        if anchor is None:
            return
        r3d = getattr(space, "region_3d", None) if space is not None else None

        if anchor["kind"] == "camera":
            cam = scene.objects.get(anchor["cam_name"])
            if cam is None:
                return
            if abs(pitch_deg) < 1e-6 and abs(yaw_deg) < 1e-6:
                if anchor.get("moved", False):
                    cam.matrix_world = anchor["cam_mw"].copy()
                return

            self._prepare_undo(burst_key="cam_nav")
            cam_mw: Matrix = anchor["cam_mw"]
            rot3 = cam_mw.to_3x3()
            right = (rot3 @ Vector((1.0, 0.0, 0.0))).normalized()
            up = (rot3 @ Vector((0.0, 1.0, 0.0))).normalized()
            fwd = -(rot3 @ Vector((0.0, 0.0, 1.0))).normalized()

            if self._nav_mode == "ORBIT":
                piv = anchor["pivot"]
                r_yaw = Matrix.Rotation(math.radians(-yaw_deg * 1.35), 4, Vector((0.0, 0.0, 1.0)))
                yawed_right = (r_yaw.to_3x3() @ right).normalized()
                r_pitch = Matrix.Rotation(math.radians(pitch_deg * 1.15), 4, yawed_right)
                t_mat = Matrix.Translation(piv) @ r_pitch @ r_yaw @ Matrix.Translation(-piv)
                cam.matrix_world = t_mat @ cam_mw
            elif self._nav_mode == "PAN":
                step = max(0.2, anchor["dist"]) * 0.015
                offset = -right * (yaw_deg * step) + up * (pitch_deg * step)
                cam.matrix_world = Matrix.Translation(offset) @ cam_mw
            else:  # DOLLY
                delta = anchor["dist"] * (1.0 - math.exp(-pitch_deg * 0.022))
                cam.matrix_world = Matrix.Translation(fwd * delta) @ cam_mw

            anchor["moved"] = True
            if bool(getattr(scene.tool_settings, "use_keyframe_insert_auto", False)):
                f = scene.frame_current
                cam.keyframe_insert(data_path="location", frame=f)
                rmode = str(getattr(cam, "rotation_mode", "XYZ"))
                rot_dp = "rotation_quaternion" if rmode == "QUATERNION" else ("rotation_axis_angle" if rmode == "AXIS_ANGLE" else "rotation_euler")
                cam.keyframe_insert(data_path=rot_dp, frame=f)
            self._commit_undo("Camera Navigation", burst_key="cam_nav")
            return

        # Standard 3D Viewport RegionView3D navigation
        base_rot: Quaternion = anchor["rot"]
        base_loc: Vector = anchor["loc"]
        base_dist: float = anchor["dist"]

        if self._nav_mode == "ORBIT":
            if r3d is not None and getattr(r3d, "view_perspective", "PERSP") == "CAMERA":
                r3d.view_perspective = "PERSP"
            self._fallback_view["perspective"] = "PERSP"
            q_yaw = Quaternion(Vector((0.0, 0.0, 1.0)), math.radians(-yaw_deg * 1.4))
            q_pitch = Quaternion(Vector((1.0, 0.0, 0.0)), math.radians(-pitch_deg * 1.15))
            next_rot = (q_yaw @ base_rot @ q_pitch).normalized()
            if r3d is not None:
                r3d.view_rotation = next_rot
            self._fallback_view["rotation"] = next_rot
        elif self._nav_mode == "PAN":
            right = base_rot @ Vector((1.0, 0.0, 0.0))
            up = base_rot @ Vector((0.0, 1.0, 0.0))
            scale = max(0.15, base_dist) * 0.016
            next_loc = base_loc - right * (yaw_deg * scale) + up * (pitch_deg * scale)
            if r3d is not None:
                r3d.view_location = next_loc
            self._fallback_view["location"] = next_loc
        else:  # DOLLY
            next_dist = max(0.05, min(25000.0, base_dist * math.exp(-pitch_deg * 0.025)))
            if r3d is not None:
                r3d.view_distance = next_dist
            self._fallback_view["distance"] = next_dist

    def _frame_selected(self, scene, space) -> tuple[str, str]:
        win, scr, area, reg, _sp = self._find_primary_view3d()
        r3d = getattr(space, "region_3d", None) if space is not None else None
        obj = self._active_object()
        if win is not None and scr is not None and area is not None and reg is not None and not bpy.app.background:
            try:
                with bpy.context.temp_override(window=win, screen=scr, area=area, region=reg):
                    bpy.ops.view3d.view_selected(use_all_regions=False)
                return ("已聚焦选中对象", "Framed selected object")
            except Exception:
                pass
        if obj is not None:
            center = obj.matrix_world.translation.copy()
            dims = getattr(obj, "dimensions", Vector((2.0, 2.0, 2.0)))
            span = max(1.5, float(max(dims.x, dims.y, dims.z)) * 2.2)
            if r3d is not None:
                if getattr(r3d, "view_perspective", "PERSP") == "CAMERA":
                    r3d.view_perspective = "PERSP"
                r3d.view_location = center
                r3d.view_distance = span
            self._fallback_view["location"] = center
            self._fallback_view["distance"] = span
            return (f"{obj.name}", f"{obj.name}")
        return ("未选中", "No Selection")

    # ── Mode Switching, Outliner Cycling, Axis Transform & Edit/Sculpt Operations ──

    def _set_object_mode(self, target_mode: str) -> bool:
        obj = self._active_object()
        if obj is None or target_mode not in self._supported_modes_for(obj):
            return False
        if self._current_mode(obj) == target_mode:
            return True
        self._flush_pending_undo()
        win, scr, area, reg, _space = self._find_primary_view3d()
        try:
            if win is not None and scr is not None and area is not None and reg is not None:
                with bpy.context.temp_override(window=win, screen=scr, area=area, region=reg, active_object=obj, object=obj):
                    bpy.ops.object.mode_set(mode=target_mode)
            else:
                bpy.ops.object.mode_set(mode=target_mode)
            return True
        except Exception:
            return False

    def _cycle_active_object(self, delta: int) -> str | None:
        scene, vl = self._active_scene_and_layer()
        cur = self._active_object()
        if cur is not None and self._current_mode(cur) != "OBJECT":
            self._set_object_mode("OBJECT")
        candidates = [o for o in scene.objects if not bool(getattr(o, "hide_viewport", False)) and not o.hide_get()]
        if not candidates:
            return None
        candidates.sort(key=lambda o: o.name)
        idx = 0
        if cur in candidates:
            idx = (candidates.index(cur) + delta) % len(candidates)
        nxt = candidates[idx]
        self._prepare_undo()
        for o in scene.objects:
            try:
                o.select_set(o is nxt)
            except Exception:
                pass
        if vl is not None:
            vl.objects.active = nxt
        self._commit_undo(f"Select {nxt.name}")
        return nxt.name

    def _apply_transform_ticks(self, scene, obj, ticks: int) -> tuple[str | None, str | None]:
        if obj is None or ticks == 0:
            return None, None
        mode = self._current_mode(obj)
        eff_axis = self._effective_axis(mode)
        mult = 0.1 if self._fine_mode else 1.0
        burst_key = f"xform:{obj.name}:{mode}:{self._transform_channel}:{eff_axis}"

        if mode == "EDIT":
            if getattr(obj, "type", "") != "MESH":
                return ("不支持", "Unsupported")
            me = obj.data
            bm = bmesh.from_edit_mesh(me)
            sel_verts = [v for v in bm.verts if v.select]
            if not sel_verts:
                return ("未选中", "No Selection")
            self._prepare_undo(burst_key=burst_key)
            center = sum((v.co for v in sel_verts), Vector((0.0, 0.0, 0.0))) / len(sel_verts)
            use_per_vert_normal = False
            if eff_axis == "NORMAL":
                sel_faces = [f for f in bm.faces if f.select]
                if sel_faces:
                    n = sum((f.normal for f in sel_faces), Vector((0.0, 0.0, 0.0)))
                else:
                    n = sum((v.normal for v in sel_verts), Vector((0.0, 0.0, 0.0)))
                if n.length > 1e-4:
                    axis_vec = n.normalized()
                else:
                    use_per_vert_normal = True
                    axis_vec = Vector((0.0, 0.0, 1.0))
            else:
                axis_vec = {"X": Vector((1.0, 0.0, 0.0)), "Y": Vector((0.0, 1.0, 0.0)), "Z": Vector((0.0, 0.0, 1.0))}.get(eff_axis, Vector((0.0, 0.0, 1.0)))

            if self._transform_channel == "LOC":
                step_d = ticks * 0.05 * mult
                if use_per_vert_normal:
                    for v in sel_verts:
                        v.co += v.normal * step_d
                else:
                    delta_v = axis_vec * step_d
                    for v in sel_verts:
                        v.co += delta_v
            elif self._transform_channel == "ROT":
                rot_m = Matrix.Rotation(math.radians(ticks * 5.0 * mult), 4, axis_vec)
                for v in sel_verts:
                    v.co = center + (rot_m @ (v.co - center))
            else:
                factor = max(0.05, 1.0 + ticks * 0.05 * mult)
                for v in sel_verts:
                    rel = v.co - center
                    if eff_axis == "NORMAL":
                        v.co = center + rel * factor
                    else:
                        proj = rel.dot(axis_vec) * axis_vec
                        perp = rel - proj
                        v.co = center + perp + proj * factor
            bm.normal_update()
            bmesh.update_edit_mesh(me)
            self._commit_undo(f"Transform {self._transform_channel}", burst_key=burst_key)
            return None, None

        target = obj
        if mode == "POSE":
            pbone = self._resolve_pose_bone(obj)
            if pbone is None:
                return ("未选骨骼", "No Bone")
            target = pbone
            burst_key = f"xform:{obj.name}:{pbone.name}:POSE:{self._transform_channel}:{eff_axis}"

        self._prepare_undo(burst_key=burst_key)
        axes = (0, 1, 2) if eff_axis == "ALL" else ({"X": (0,), "Y": (1,), "Z": (2,)}.get(eff_axis, (0,)))
        unit_vecs = (Vector((1.0, 0.0, 0.0)), Vector((0.0, 1.0, 0.0)), Vector((0.0, 0.0, 1.0)))

        if self._transform_channel == "LOC":
            step = ticks * 0.1 * mult
            for a in axes:
                target.location[a] += step
            dp = "location"
        elif self._transform_channel == "ROT":
            step = math.radians(ticks * 5.0 * mult)
            rmode = str(getattr(target, "rotation_mode", "XYZ"))
            if rmode == "QUATERNION":
                q_delta = Quaternion()
                for a in axes:
                    q_delta = Quaternion(unit_vecs[a], step) @ q_delta
                target.rotation_quaternion = (q_delta @ target.rotation_quaternion).normalized()
                dp = "rotation_quaternion"
            elif rmode == "AXIS_ANGLE":
                aa = target.rotation_axis_angle
                v = Vector((float(aa[1]), float(aa[2]), float(aa[3])))
                q_cur = Quaternion(v.normalized() if v.length > 1e-6 else Vector((0.0, 0.0, 1.0)), float(aa[0]))
                q_delta = Quaternion()
                for a in axes:
                    q_delta = Quaternion(unit_vecs[a], step) @ q_delta
                q_nxt = (q_delta @ q_cur).normalized()
                ax_nxt, ang_nxt = q_nxt.to_axis_angle()
                target.rotation_axis_angle = (ang_nxt, ax_nxt.x, ax_nxt.y, ax_nxt.z)
                dp = "rotation_axis_angle"
            else:
                for a in axes:
                    target.rotation_euler[a] += step
                dp = "rotation_euler"
        else:
            factor = max(0.05, 1.0 + ticks * 0.05 * mult)
            for a in axes:
                cur_s = float(target.scale[a])
                sign = -1.0 if cur_s < 0.0 else 1.0
                target.scale[a] = sign * max(0.001, abs(cur_s) * factor)
            dp = "scale"

        if bool(getattr(scene.tool_settings, "use_keyframe_insert_auto", False)):
            try:
                target.keyframe_insert(data_path=dp, frame=scene.frame_current)
            except Exception:
                pass
        self._commit_undo(f"Transform {self._transform_channel}", burst_key=burst_key)
        return None, None

    def _run_edit_mesh_op(self, scene, obj, op_id: str) -> tuple[str | None, str | None]:
        if obj is None or getattr(obj, "type", "") != "MESH" or self._current_mode(obj) != "EDIT":
            return None, None
        me = obj.data
        bm = bmesh.from_edit_mesh(me)
        msm = tuple(getattr(scene.tool_settings, "mesh_select_mode", (True, False, False)))

        if op_id == "mesh_select_all":
            self._prepare_undo()
            any_sel = any(v.select for v in bm.verts)
            want = not any_sel
            for v in bm.verts:
                v.select = want
            for e in bm.edges:
                e.select = want
            for f in bm.faces:
                f.select = want
            bm.select_flush(want)
            bmesh.update_edit_mesh(me)
            self._commit_undo("Toggle Select All")
            return ("全选" if want else "清空", "All" if want else "None")

        if op_id == "mesh_extrude":
            sel_faces = [f for f in bm.faces if f.select]
            sel_edges = [e for e in bm.edges if e.select]
            sel_verts = [v for v in bm.verts if v.select]
            if not sel_verts:
                return ("未选中", "No Selection")
            self._prepare_undo()
            if sel_faces:
                region_edges = list({e for f in sel_faces for e in f.edges})
                region_verts = list({v for f in sel_faces for v in f.verts})
                has_boundary_to_unselected = any(
                    any(not lf.select for lf in e.link_faces) or e.is_boundary
                    for e in region_edges
                )
                res = bmesh.ops.extrude_face_region(bm, geom=[*sel_faces, *region_edges, *region_verts])
                geom_extruded = res.get("geom", [])
                new_verts = [el for el in geom_extruded if isinstance(el, bmesh.types.BMVert)]
                new_faces = [el for el in geom_extruded if isinstance(el, bmesh.types.BMFace)]
                if has_boundary_to_unselected:
                    for f in list(sel_faces):
                        if f.is_valid:
                            bm.faces.remove(f)
                bm.normal_update()
                avg_n = sum((f.normal for f in new_faces if f.is_valid), Vector((0.0, 0.0, 0.0)))
                if avg_n.length > 1e-4:
                    bmesh.ops.translate(bm, verts=new_verts, vec=avg_n.normalized() * 0.25)
                else:
                    for v in new_verts:
                        v.co += v.normal * 0.25
                for v in bm.verts:
                    v.select = False
                for e in bm.edges:
                    e.select = False
                for f in bm.faces:
                    f.select = False
                for f in new_faces:
                    if f.is_valid:
                        f.select = True
                for f in new_faces:
                    if f.is_valid:
                        for e in f.edges:
                            e.select = True
                        for v in f.verts:
                            v.select = True
                self._transform_channel = "LOC"
                self._transform_axis = "NORMAL"
            elif sel_edges:
                res = bmesh.ops.extrude_edge_only(bm, edges=sel_edges)
                new_verts = [el for el in res.get("geom", []) if isinstance(el, bmesh.types.BMVert)]
                bmesh.ops.translate(bm, verts=new_verts, vec=Vector((0.0, 0.0, 0.25)))
                for v in bm.verts:
                    v.select = v in new_verts
            else:
                res = bmesh.ops.extrude_vert_indiv(bm, verts=sel_verts)
                new_verts = res.get("verts", [])
                bmesh.ops.translate(bm, verts=new_verts, vec=Vector((0.0, 0.0, 0.25)))
                for v in bm.verts:
                    v.select = v in new_verts
            bm.select_flush_mode()
            bm.normal_update()
            bmesh.update_edit_mesh(me)
            self._commit_undo("Extrude Selection")
            return ("已挤出", "Extruded")

        if op_id == "mesh_inset":
            sel_faces = [f for f in bm.faces if f.select]
            if not sel_faces:
                return ("未选面", "No Face")
            self._prepare_undo()
            bmesh.ops.inset_region(bm, faces=sel_faces, thickness=0.1, depth=0.0, use_even_offset=True)
            bm.normal_update()
            bmesh.update_edit_mesh(me)
            self._commit_undo("Inset Faces")
            return ("已内插", "Inset")

        if op_id == "mesh_bevel":
            sel_edges = [e for e in bm.edges if e.select]
            sel_verts = [v for v in bm.verts if v.select]
            if not sel_edges and not sel_verts:
                return ("未选中", "No Selection")
            self._prepare_undo()
            geom = [*sel_verts, *sel_edges] if sel_edges else sel_verts
            affect = "EDGES" if sel_edges else "VERTICES"
            bmesh.ops.bevel(bm, geom=geom, offset=0.06, segments=2, affect=affect)
            bm.normal_update()
            bmesh.update_edit_mesh(me)
            self._commit_undo("Bevel Selection")
            return ("已倒角", "Beveled")

        if op_id == "mesh_subdivide":
            sel_edges = [e for e in bm.edges if e.select]
            if not sel_edges:
                return ("未选中", "No Selection")
            self._prepare_undo()
            bmesh.ops.subdivide_edges(bm, edges=sel_edges, cuts=1, use_grid_fill=True)
            bm.normal_update()
            bmesh.update_edit_mesh(me)
            self._commit_undo("Subdivide Selection")
            return ("已细分", "Subdivided")

        if op_id == "mesh_delete":
            self._prepare_undo()
            if len(msm) > 2 and msm[2]:
                targets = [f for f in bm.faces if f.select]
                if targets:
                    bmesh.ops.delete(bm, geom=targets, context="FACES")
            elif len(msm) > 1 and msm[1]:
                targets = [e for e in bm.edges if e.select]
                if targets:
                    bmesh.ops.delete(bm, geom=targets, context="EDGES_FACES")
            else:
                targets = [v for v in bm.verts if v.select]
                if targets:
                    bmesh.ops.delete(bm, geom=targets, context="VERTS")
            bmesh.update_edit_mesh(me)
            self._commit_undo("Delete Mesh Elements")
            return ("已删除", "Deleted")

        return None, None

    # ── Sculpt Mode Helpers (Blender 4.2 & 5.x Compatible) ──

    def _sculpt_and_ups(self, scene):
        sculpt = getattr(scene.tool_settings, "sculpt", None)
        ups = getattr(sculpt, "unified_paint_settings", None) if sculpt is not None else None
        if ups is None:
            ups = getattr(scene.tool_settings, "unified_paint_settings", None)
        return sculpt, ups

    def _read_sculpt_state(self, scene, obj) -> tuple[str, int, float, bool]:
        sculpt, ups = self._sculpt_and_ups(scene)
        brush = getattr(sculpt, "brush", None) if sculpt is not None else None
        b_id = "DRAW"
        if brush is not None:
            st = str(getattr(brush, "sculpt_tool", "")).upper()
            bname = brush.name.upper()
            if st in ("CLAY_STRIPS", "CREASE", "GRAB", "SMOOTH", "DRAW"):
                b_id = st
            elif "CLAY" in bname:
                b_id = "CLAY_STRIPS"
            elif "CREASE" in bname:
                b_id = "CREASE"
            elif "GRAB" in bname:
                b_id = "GRAB"
            elif "SMOOTH" in bname:
                b_id = "SMOOTH"

        size = 50
        if ups is not None and bool(getattr(ups, "use_unified_size", True)):
            size = int(round(float(getattr(ups, "size", 50))))
        elif brush is not None:
            size = int(round(float(getattr(brush, "size", 50))))

        strength = 0.5
        if ups is not None and bool(getattr(ups, "use_unified_strength", True)):
            strength = round(float(getattr(ups, "strength", 0.5)), 2)
        elif brush is not None:
            strength = round(float(getattr(brush, "strength", 0.5)), 2)

        sym_x = True
        if obj is not None and getattr(obj, "type", "") == "MESH" and hasattr(obj.data, "use_mirror_x"):
            sym_x = bool(obj.data.use_mirror_x)
        elif sculpt is not None and hasattr(sculpt, "use_symmetry_x"):
            sym_x = bool(sculpt.use_symmetry_x)

        return b_id, max(4, min(300, size)), max(0.05, min(1.0, strength)), sym_x

    def _activate_sculpt_brush(self, scene, target_tool: str) -> None:
        sculpt = getattr(scene.tool_settings, "sculpt", None)
        if sculpt is None:
            return
        for b in bpy.data.brushes:
            if getattr(b, "use_paint_sculpt", False) and str(getattr(b, "sculpt_tool", "")).upper() == target_tool:
                sculpt.brush = b
                return
        asset_names = {
            "DRAW": "Draw",
            "CLAY_STRIPS": "Clay Strips",
            "CREASE": "Crease",
            "GRAB": "Grab",
            "SMOOTH": "Smooth",
        }
        aname = asset_names.get(target_tool)
        if aname and hasattr(bpy.ops, "brush") and hasattr(bpy.ops.brush, "asset_activate"):
            win, scr, area, reg, _sp = self._find_primary_view3d()
            rel_path = f"Brushes\\\\Essentials_brushes-mesh_sculpt.blend\\\\Brush\\\\{aname}"
            for sep_path in (rel_path, rel_path.replace("\\\\", "/")):
                try:
                    if win is not None and scr is not None and area is not None and reg is not None:
                        with bpy.context.temp_override(window=win, screen=scr, area=area, region=reg):
                            bpy.ops.brush.asset_activate(asset_library_type="ESSENTIALS", relative_asset_identifier=sep_path)
                    else:
                        bpy.ops.brush.asset_activate(asset_library_type="ESSENTIALS", relative_asset_identifier=sep_path)
                    return
                except Exception:
                    continue

    # ── Animation Playback & Main Dispatch ──

    def _set_animation_playback(self, want_play: bool, reverse: bool = False) -> None:
        win, scr, area, reg, _space = self._find_primary_view3d()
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
            self._flush_pending_undo()
            self._nav_active = False
            self._nav_anchor = None
            self._detach_scene_handlers()
            self._restore_clean_viewport()
            return None

        if method == "activate":
            wrect = msg.get("windowRect")
            self._target_window_rect = wrect if isinstance(wrect, dict) else None
            dpi = msg.get("dpiScalePercent")
            self._target_dpi_scale = float(dpi) if isinstance(dpi, (int, float)) and dpi > 0 else 100.0
            wtitle = msg.get("windowTitle")
            self._target_window_title = str(wtitle) if isinstance(wtitle, str) else ""
            self._attach_scene_handlers()
            surface = self.build_surface()
            state = self.collect_state()
            self._last_pushed_state = dict(state)
            return {"id": req_id, "ok": True, "surface": surface, "state": state}

        if method == "deactivate":
            self._flush_pending_undo()
            self._nav_active = False
            self._nav_anchor = None
            self._detach_scene_handlers()
            self._restore_clean_viewport()
            return {"id": req_id, "ok": True}

        if method == "invoke":
            self._in_invoke = True
            try:
                return {"id": req_id, "ok": True, **self._handle_invoke(msg)}
            finally:
                self._in_invoke = False

        return {"id": req_id, "ok": False, "error": "unknown_method"}

    def _handle_invoke(self, msg: dict) -> dict:
        control_id = str(msg.get("controlId", ""))
        event = str(msg.get("event", ""))
        value = msg.get("value")
        imu = msg.get("imu")

        scene, _vl = self._active_scene_and_layer()
        if scene is None:
            state = self.collect_state()
            self._last_pushed_state = dict(state)
            return {
                "statePatch": state,
                "notice": "多窗口冲突",
                "noticeEn": "Multi-Window",
            }
        win, scr, area, reg, space = self._find_primary_view3d()
        r3d = getattr(space, "region_3d", None) if space is not None else None
        obj = self._active_object()

        notice_zh = None
        notice_en = None
        rendered_path = None

        if control_id == "undo_action" and event == "tap":
            if self._run_undo_or_redo(is_redo=False):
                notice_zh, notice_en = "已撤销", "Undone"
            else:
                notice_zh, notice_en = "无历史", "No Undo"

        elif control_id == "redo_action" and event == "tap":
            if self._run_undo_or_redo(is_redo=True):
                notice_zh, notice_en = "已重做", "Redone"
            else:
                notice_zh, notice_en = "无重做", "No Redo"

        elif control_id == "nav_mode" and isinstance(value, str) and value in ("ORBIT", "PAN", "DOLLY"):
            self._nav_mode = value

        elif control_id == "viewport_nav_pad":
            if event == "down":
                self._begin_viewport_nav(scene, space)
            elif event == "imu" and isinstance(imu, dict):
                self._update_viewport_nav(
                    scene,
                    space,
                    float(imu.get("pitch", 0.0)),
                    float(imu.get("yaw", 0.0)),
                )
            elif event == "up":
                self._flush_pending_undo()
                self._nav_active = False
                self._nav_anchor = None

        elif control_id == "view_preset" and isinstance(value, str):
            if value in VIEW_PRESET_QUATS:
                q = VIEW_PRESET_QUATS[value].copy()
                if r3d is not None:
                    if getattr(r3d, "view_perspective", "PERSP") == "CAMERA":
                        r3d.view_perspective = "ORTHO"
                    r3d.view_rotation = q
                self._fallback_view["rotation"] = q
            elif value in ("PERSP", "ORTHO"):
                if r3d is not None:
                    r3d.view_perspective = value
                self._fallback_view["perspective"] = value

        elif control_id == "frame_selected" and event == "tap":
            notice_zh, notice_en = self._frame_selected(scene, space)

        elif control_id == "camera_view_toggle" and event == "tap":
            eff_cam = self._effective_viewport_camera(scene, space)
            if eff_cam is None:
                notice_zh, notice_en = "无摄像机", "No Camera"
            else:
                cur_p = getattr(r3d, "view_perspective", self._fallback_view["perspective"]) if r3d is not None else self._fallback_view["perspective"]
                nxt_p = "PERSP" if cur_p == "CAMERA" else "CAMERA"
                if r3d is not None:
                    r3d.view_perspective = nxt_p
                self._fallback_view["perspective"] = nxt_p

        elif control_id == "clean_viewport" and event == "tap":
            if self._is_clean_viewport_active():
                self._restore_clean_viewport()
            else:
                self._enter_clean_viewport()

        elif control_id == "object_mode" and isinstance(value, str):
            self._set_object_mode(value)

        elif control_id == "shading_mode" and isinstance(value, str) and space is not None:
            if value in ("WIREFRAME", "SOLID", "MATERIAL", "RENDERED"):
                try:
                    space.shading.type = value
                except Exception:
                    pass

        elif control_id == "xray_toggle" and event == "tap" and space is not None:
            space.shading.show_xray = not bool(getattr(space.shading, "show_xray", False))

        elif control_id == "overlays_toggle" and event == "tap" and space is not None:
            space.overlay.show_overlays = not bool(getattr(space.overlay, "show_overlays", True))

        elif control_id == "transform_channel" and isinstance(value, str) and value in ("LOC", "ROT", "SCALE"):
            self._transform_channel = value

        elif control_id == "transform_axis" and isinstance(value, str) and value in ("X", "Y", "Z", "ALL", "NORMAL"):
            self._transform_axis = value

        elif control_id == "fine_mode" and event == "tap":
            self._fine_mode = not self._fine_mode

        elif control_id == "transform_dial" and event == "change" and isinstance(value, (int, float)):
            notice_zh, notice_en = self._apply_transform_ticks(scene, obj, int(round(value)))

        elif control_id == "select_prev_obj" and event == "tap":
            picked = self._cycle_active_object(-1)
            if picked:
                notice_zh, notice_en = f"{picked}", f"{picked}"

        elif control_id == "select_next_obj" and event == "tap":
            picked = self._cycle_active_object(1)
            if picked:
                notice_zh, notice_en = f"{picked}", f"{picked}"

        elif control_id == "local_view_toggle" and event == "tap":
            if win is not None and scr is not None and area is not None and reg is not None and not bpy.app.background:
                try:
                    with bpy.context.temp_override(window=win, screen=scr, area=area, region=reg):
                        bpy.ops.view3d.localview()
                except Exception:
                    pass

        elif control_id == "edit_select_mode" and isinstance(value, str) and getattr(obj, "type", "") == "MESH" and self._current_mode(obj) == "EDIT":
            mapping = {
                "VERT": (True, False, False, "VERT"),
                "EDGE": (False, True, False, "EDGE"),
                "FACE": (False, False, True, "FACE"),
            }.get(value)
            if mapping is not None:
                scene.tool_settings.mesh_select_mode = (mapping[0], mapping[1], mapping[2])
                try:
                    bm = bmesh.from_edit_mesh(obj.data)
                    bm.select_mode = {mapping[3]}
                    bm.select_flush_mode()
                    bmesh.update_edit_mesh(obj.data)
                except Exception:
                    pass

        elif control_id in ("mesh_select_all", "mesh_extrude", "mesh_inset", "mesh_bevel", "mesh_subdivide", "mesh_delete") and event == "tap":
            notice_zh, notice_en = self._run_edit_mesh_op(scene, obj, control_id)

        elif control_id == "sculpt_brush" and isinstance(value, str):
            self._activate_sculpt_brush(scene, value)

        elif control_id == "sculpt_radius" and isinstance(value, (int, float)):
            sz = int(max(4, min(300, round(value))))
            sculpt, ups = self._sculpt_and_ups(scene)
            if ups is not None:
                ups.size = sz
            if sculpt is not None and getattr(sculpt, "brush", None) is not None:
                sculpt.brush.size = sz

        elif control_id == "sculpt_strength" and isinstance(value, (int, float)):
            st_val = max(0.05, min(1.0, float(value)))
            sculpt, ups = self._sculpt_and_ups(scene)
            if ups is not None:
                ups.strength = st_val
            if sculpt is not None and getattr(sculpt, "brush", None) is not None:
                sculpt.brush.strength = st_val

        elif control_id == "sculpt_sym_x" and event == "tap":
            sculpt = getattr(scene.tool_settings, "sculpt", None)
            if obj is not None and getattr(obj, "type", "") == "MESH" and hasattr(obj.data, "use_mirror_x"):
                nxt = not bool(obj.data.use_mirror_x)
                obj.data.use_mirror_x = nxt
                if sculpt is not None and hasattr(sculpt, "use_symmetry_x"):
                    sculpt.use_symmetry_x = nxt
            elif sculpt is not None and hasattr(sculpt, "use_symmetry_x"):
                sculpt.use_symmetry_x = not bool(sculpt.use_symmetry_x)

        elif control_id == "sculpt_remesh" and event == "tap" and obj is not None and getattr(obj, "type", "") == "MESH":
            self._flush_pending_undo()
            try:
                if win is not None and scr is not None and area is not None and reg is not None:
                    with bpy.context.temp_override(window=win, screen=scr, area=area, region=reg, active_object=obj, object=obj):
                        bpy.ops.object.voxel_remesh()
                else:
                    bpy.ops.object.voxel_remesh()
                notice_zh, notice_en = "已重构", "Remeshed"
            except Exception:
                notice_zh, notice_en = "不支持", "Unavailable"

        elif control_id in self._inspector_bindings:
            self._apply_inspector_control(scene, space, control_id, event, value)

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

        elif control_id == "insert_keyframe" and event == "tap":
            target = obj
            if obj is not None and self._current_mode(obj) == "POSE":
                pbone = self._resolve_pose_bone(obj)
                if pbone is None:
                    target = None
                    notice_zh, notice_en = "未选骨骼", "No Bone"
                else:
                    target = pbone
            if target is not None:
                self._prepare_undo()
                f = scene.frame_current
                target.keyframe_insert(data_path="location", frame=f)
                rmode = str(getattr(target, "rotation_mode", "XYZ"))
                rot_dp = "rotation_quaternion" if rmode == "QUATERNION" else ("rotation_axis_angle" if rmode == "AXIS_ANGLE" else "rotation_euler")
                target.keyframe_insert(data_path=rot_dp, frame=f)
                target.keyframe_insert(data_path="scale", frame=f)
                self._commit_undo("Insert Keyframe")
                notice_zh, notice_en = f"关键帧 F{f}", f"Key F{f}"
            elif notice_zh is None:
                notice_zh, notice_en = "未选中", "No Selection"

        elif control_id == "auto_key_toggle" and event == "tap":
            cur_ak = bool(getattr(scene.tool_settings, "use_keyframe_insert_auto", False))
            scene.tool_settings.use_keyframe_insert_auto = not cur_ak

        elif control_id == "save_blend" and event == "tap":
            if bpy.data.is_saved and bpy.data.filepath:
                try:
                    bpy.ops.wm.save_mainfile()
                    notice_zh, notice_en = "已保存", "Saved"
                except Exception:
                    notice_zh, notice_en = "保存失败", "Save Failed"
            else:
                notice_zh, notice_en = "尚未另存", "Unsaved"

        elif control_id == "render_still" and event == "tap" and not self._rendering:
            self._flush_pending_undo()
            self._rendering = True
            try:
                out_dir = Path(tempfile.gettempdir()) / "orbis-blender-renders"
                out_dir.mkdir(parents=True, exist_ok=True)
                out_file = out_dir / f"orbis-render-{int(time.time() * 1000)}.png"
                prev_path = scene.render.filepath
                ims = scene.render.image_settings
                prev_fmt = ims.file_format
                prev_ims_attrs = {
                    k: getattr(ims, k)
                    for k in ("color_mode", "color_depth", "exr_codec", "compression", "quality", "tiff_codec", "jpeg2k_codec")
                    if hasattr(ims, k)
                }
                try:
                    scene.render.filepath = str(out_file)
                    ims.file_format = "PNG"
                    if scene.camera is not None:
                        bpy.ops.render.render(write_still=True, scene=scene.name)
                    elif win is not None and scr is not None and area is not None and reg is not None and not bpy.app.background:
                        with bpy.context.temp_override(window=win, screen=scr, area=area, region=reg):
                            bpy.ops.render.opengl(write_still=True)
                    else:
                        notice_zh, notice_en = "无摄像机", "No Camera"
                finally:
                    scene.render.filepath = prev_path
                    ims.file_format = prev_fmt
                    for k, v in prev_ims_attrs.items():
                        try:
                            setattr(ims, k, v)
                        except Exception:
                            pass
                if out_file.exists():
                    rendered_path = str(out_file)
                    notice_zh, notice_en = "已渲染", "Rendered"
            finally:
                self._rendering = False

        res: dict = {}
        next_sig = self._surface_signature()
        if next_sig != self._last_surface_sig:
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

    def _apply_inspector_control(self, scene, space, cid: str, event: str, value) -> None:
        spec = self._inspector_bindings.get(cid)
        if not spec:
            return
        kind = spec[0]
        obj = scene.objects.get(spec[1])
        if obj is None:
            return

        if kind == "cam_lens" and isinstance(value, (int, float)) and getattr(obj, "data", None) is not None:
            bkey = f"insp:{cid}"
            self._prepare_undo(burst_key=bkey)
            obj.data.lens = max(1.0, float(value))
            self._commit_undo("Camera Focal Length", burst_key=bkey)
        elif kind == "cam_dof" and event == "tap" and getattr(obj, "data", None) is not None:
            self._prepare_undo()
            obj.data.dof.use_dof = not bool(obj.data.dof.use_dof)
            self._commit_undo("Toggle Camera DOF")
        elif kind == "cam_fstop" and isinstance(value, (int, float)) and getattr(obj, "data", None) is not None:
            bkey = f"insp:{cid}"
            self._prepare_undo(burst_key=bkey)
            obj.data.dof.use_dof = True
            obj.data.dof.aperture_fstop = max(0.1, float(value))
            self._commit_undo("Camera Aperture", burst_key=bkey)
        elif kind == "lock_cam" and event == "tap" and space is not None:
            space.lock_camera = not bool(getattr(space, "lock_camera", False))
        elif kind == "light_energy" and isinstance(value, (int, float)) and getattr(obj, "data", None) is not None:
            bkey = f"insp:{cid}"
            self._prepare_undo(burst_key=bkey)
            obj.data.energy = max(0.0, float(value))
            self._commit_undo("Light Power", burst_key=bkey)
        elif kind == "light_attr" and isinstance(value, (int, float)) and getattr(obj, "data", None) is not None:
            bkey = f"insp:{cid}"
            self._prepare_undo(burst_key=bkey)
            setattr(obj.data, spec[2], max(0.001, float(value)))
            self._commit_undo("Light Size", burst_key=bkey)
        elif kind == "mod_prop" and isinstance(value, (int, float)):
            mod = obj.modifiers.get(spec[2])
            if mod is not None:
                bkey = f"insp:{cid}"
                self._prepare_undo(burst_key=bkey)
                cast_fn = spec[4]
                setattr(mod, spec[3], cast_fn(round(value) if cast_fn is int else value))
                self._commit_undo(f"Modifier {mod.name}", burst_key=bkey)
        elif kind == "gn_input":
            mod = obj.modifiers.get(spec[2])
            if mod is not None:
                ident = spec[3]
                cast_fn = spec[4]
                ok_gn, cur_val = _read_gn_input(mod, ident)
                if ok_gn:
                    wrote = False
                    if cast_fn is bool and event == "tap":
                        self._prepare_undo()
                        wrote = _write_gn_input(mod, ident, not bool(cur_val))
                        if wrote:
                            self._commit_undo(f"Geometry Nodes {mod.name}")
                    elif isinstance(value, (int, float)):
                        bkey = f"insp:{cid}"
                        self._prepare_undo(burst_key=bkey)
                        wrote = _write_gn_input(mod, ident, int(round(value)) if cast_fn is int else float(value))
                        if wrote:
                            self._commit_undo(f"Geometry Nodes {mod.name}", burst_key=bkey)
                    if wrote:
                        obj.update_tag()
                        if getattr(obj, "data", None) is not None and hasattr(obj.data, "update"):
                            try:
                                obj.data.update()
                            except Exception:
                                pass


_ORBIS_BRIDGE_SINGLETON: OrbisBlenderWorkstationBridge | None = None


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
    bridge = OrbisBlenderWorkstationBridge()
    bridge.start()
    _ORBIS_BRIDGE_SINGLETON = bridge


if __name__ == "__main__":
    register()
`;

const BLENDER_STDIO_WORKER_MJS = `// Standard Orbis Stage stdio JSON-RPC 2.0 plugin worker for blender-studio (v6 Clean Hierarchy).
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

const V6_CONTROL_PATCHES = {
  viewport_nav_pad: { label: "3D 视口", labelEn: "3D View" },
  frame_selected: { label: "聚焦", labelEn: "Frame" },
  camera_view_toggle: { label: "相机", labelEn: "Cam" },
  clean_viewport: { label: "净空", labelEn: "Clean" },
  xray_toggle: { label: "透显", labelEn: "X-Ray" },
  overlays_toggle: { label: "辅助层", labelEn: "Overlay" },
  transform_dial: { label: "变换", labelEn: "Xform" },
  select_prev_obj: { label: "上个", labelEn: "Prev" },
  select_next_obj: { label: "下个", labelEn: "Next" },
  local_view_toggle: { label: "独显", labelEn: "Solo" },
  fine_mode: { label: "精调", labelEn: "Fine" },
  mesh_select_all: { label: "全选", labelEn: "All" },
  mesh_extrude: { label: "挤出", labelEn: "Extrude" },
  mesh_inset: { label: "内插", labelEn: "Inset" },
  mesh_bevel: { label: "倒角", labelEn: "Bevel" },
  mesh_delete: { label: "删除", labelEn: "Delete" },
  sculpt_radius: { label: "半径", labelEn: "Radius" },
  sculpt_strength: { label: "力度", labelEn: "Strength" },
  sculpt_sym_x: { label: "对称", labelEn: "Sym X" },
  sculpt_remesh: { label: "重构", labelEn: "Remesh" },
  insp_cam_lens: { label: "焦距", labelEn: "Lens" },
  insp_cam_dof: { label: "景深", labelEn: "DOF" },
  insp_cam_fstop: { label: "光圈", labelEn: "f-stop" },
  insp_lock_cam: { label: "锁相机", labelEn: "Lock" },
  insp_light_energy: { label: "功率", labelEn: "Power" },
  insp_light_size: { label: "尺寸", labelEn: "Size" },
  timeline_dial: { label: "帧", labelEn: "Frame" },
  insert_keyframe: { label: "关键帧", labelEn: "Key" },
  auto_key_toggle: { label: "自动帧", labelEn: "Auto" },
  save_blend: { label: "保存", labelEn: "Save" },
  render_still: { label: "渲染", labelEn: "Render" },
};

const V6_SEG_OPTION_LABELS = {
  PERSP: ["透视", "Persp"],
  FRONT: ["正视", "Front"],
  RIGHT: ["右视", "Right"],
  TOP: ["顶视", "Top"],
  ORTHO: ["正交", "Ortho"],
  LOC: ["移动", "Move"],
  ROT: ["旋转", "Rot"],
  SCALE: ["缩放", "Scale"],
  X: ["X", "X"],
  Y: ["Y", "Y"],
  Z: ["Z", "Z"],
  ALL: ["全轴", "XYZ"],
  NORMAL: ["法向", "Norm"],
  VERT: ["点", "Vert"],
  EDGE: ["边", "Edge"],
  FACE: ["面", "Face"],
};

function cleanControlForV6(ctrl) {
  const next = { ...ctrl };
  delete next.hint;
  delete next.hintEn;
  if (next.id === "transform_dial") {
    delete next.stepLabel;
    delete next.stepLabelEn;
  }
  const patch = V6_CONTROL_PATCHES[next.id];
  if (patch) {
    next.label = patch.label;
    next.labelEn = patch.labelEn;
  } else if (typeof next.label === "string") {
    next.label = next.label
      .replace(/ · 视口细分$/, "·细分")
      .replace(/ · 倒角宽度$/, "·宽度")
      .replace(/ · 倒角段数$/, "·段数")
      .replace(/ · 阵列数量$/, "·数量")
      .replace(/ · /g, "·");
  }
  if (next.kind === "segmented" && Array.isArray(next.options)) {
    next.options = next.options.map((opt) => {
      const mapped = V6_SEG_OPTION_LABELS[opt.id];
      return mapped ? { ...opt, label: mapped[0], labelEn: mapped[1] } : opt;
    });
  }
  return next;
}

/**
 * Live-upgrades surfaces emitted by an already-running v5 Blender bridge (so unsaved running
 * Blender projects immediately render the clean 4-tab v6 UI without requiring a restart).
 */
function normalizeBlenderSurface(surface) {
  if (!surface || !Array.isArray(surface.sections)) return surface;
  const secMap = new Map(surface.sections.map((s) => [s.id, s]));
  if (!secMap.has("mode_shading")) {
    return surface;
  }
  const byId = new Map();
  for (const sec of surface.sections) {
    for (const c of sec.controls || []) {
      byId.set(c.id, cleanControlForV6(c));
    }
  }
  const pick = (...ids) => ids.map((id) => byId.get(id)).filter(Boolean);

  const viewportSec = {
    id: "viewport_nav",
    title: "视口",
    titleEn: "View",
    controls: pick("nav_mode", "viewport_nav_pad", "view_preset", "frame_selected", "camera_view_toggle", "clean_viewport"),
  };

  const hasObjectTransform = secMap.has("object_transform_deck");
  const hasEditDeck = secMap.has("edit_modeling_deck");
  const transformControls = hasEditDeck
    ? pick("transform_channel", "transform_axis", "transform_dial", "mesh_select_all", "fine_mode")
    : hasObjectTransform
      ? pick("transform_channel", "transform_axis", "transform_dial", "select_prev_obj", "select_next_obj", "local_view_toggle", "fine_mode")
      : [];

  const contextControls = [];
  if (byId.has("object_mode")) contextControls.push(byId.get("object_mode"));
  if (hasEditDeck) {
    contextControls.push(...pick("edit_select_mode", "shading_mode", "mesh_extrude", "mesh_inset", "mesh_bevel", "mesh_delete"));
  } else if (secMap.has("sculpt_deck")) {
    contextControls.push(...pick("sculpt_brush", "sculpt_radius", "sculpt_strength", "sculpt_sym_x", "sculpt_remesh"));
  } else {
    if (byId.has("shading_mode")) contextControls.push(byId.get("shading_mode"));
    const insp = secMap.get("active_inspector");
    if (insp && Array.isArray(insp.controls)) {
      let sliders = 0;
      let buttons = 0;
      for (const rawCtrl of insp.controls) {
        const cleaned = cleanControlForV6(rawCtrl);
        if (cleaned.kind === "button" && !cleaned.wide) {
          if (buttons >= 2) continue;
          buttons += 1;
        } else if (cleaned.kind === "slider") {
          if (sliders >= 2) continue;
          sliders += 1;
        }
        contextControls.push(cleaned);
      }
    }
    contextControls.push(...pick("xray_toggle", "overlays_toggle"));
  }

  const timelineSec = {
    id: "timeline_delivery",
    title: "动画",
    titleEn: "Anim",
    controls: pick("timeline_dial", "insert_keyframe", "auto_key_toggle", "save_blend", "render_still"),
  };

  const outSections = [viewportSec];
  if (transformControls.length > 0) {
    outSections.push({ id: "transform_deck", title: "变换", titleEn: "Xform", controls: transformControls });
  }
  outSections.push({ id: "context_deck", title: "模式", titleEn: "Mode", controls: contextControls });
  outSections.push(timelineSec);

  return {
    ...surface,
    title: "Blender",
    titleEn: "Blender",
    shortTitle: "Blender",
    shortTitleEn: "Blender",
    sections: outSections,
  };
}

function buildFallbackSurface() {
  return {
    pluginId: "blender-studio",
    title: "Blender",
    titleEn: "Blender",
    shortTitle: "Blender",
    shortTitleEn: "Blender",
    icon: "cube.transparent.fill",
    status: {
      id: "workspace_status",
      actionId: "fb_undo",
      actionLabel: "撤销",
      actionLabelEn: "Undo",
      actionIcon: "arrow.uturn.backward",
    },
    pinnedIds: ["fb_frame_sel", "fb_tab_mode", "fb_undo", "relaunch_blender_bridge"],
    sections: [
      {
        id: "quick_keys",
        title: "快捷",
        titleEn: "Quick",
        controls: [
          {
            kind: "button",
            id: "relaunch_blender_bridge",
            label: "接入双向桥",
            labelEn: "Connect Bridge",
            icon: "arrow.clockwise.circle.fill",
            behavior: "tap",
            tone: "accent",
            wide: true,
          },
          {
            kind: "button",
            id: "fb_frame_sel",
            label: "聚焦",
            labelEn: "Frame",
            icon: "scope",
            behavior: "tap",
            tone: "accent",
          },
          {
            kind: "button",
            id: "fb_tab_mode",
            label: "模式",
            labelEn: "Mode",
            icon: "cube.fill",
            behavior: "tap",
          },
          {
            kind: "button",
            id: "fb_view_cam",
            label: "相机",
            labelEn: "Cam",
            icon: "video.fill",
            behavior: "tap",
          },
          {
            kind: "button",
            id: "fb_play",
            label: "播放",
            labelEn: "Play",
            icon: "playpause.fill",
            behavior: "tap",
          },
        ],
      },
    ],
  };
}

function buildFallbackState() {
  return {};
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

async function connectBridge(targetParams) {
  const pid = targetParams.pid;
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
      writeStdout({
        jsonrpc: "2.0",
        method: "surface.updated",
        params: { surface: normalizeBlenderSurface(msg.surface), state: msg.state || {} },
      });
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
    const actRes = await callBridge(
      "activate",
      {
        ...(targetParams.windowId ? { windowId: targetParams.windowId } : {}),
        ...(targetParams.windowTitle ? { windowTitle: targetParams.windowTitle } : {}),
        ...(targetParams.windowRect ? { windowRect: targetParams.windowRect } : {}),
        ...(targetParams.dpiScalePercent ? { dpiScalePercent: targetParams.dpiScalePercent } : {}),
      },
      4000,
    );
    bridged = true;
    return { surface: normalizeBlenderSurface(actRes.surface), state: actRes.state || {} };
  } catch {
    closeBridge();
    return null;
  }
}

const FALLBACK_KEY_MAP = {
  fb_frame_sel: { key: "NumpadDecimal" },
  fb_tab_mode: { key: "Tab" },
  fb_view_front: { key: "Numpad1" },
  fb_view_right: { key: "Numpad3" },
  fb_view_top: { key: "Numpad7" },
  fb_view_cam: { key: "Numpad0" },
  fb_play: { key: "Space" },
  fb_undo: { key: "z", modifiers: ["primary"] },
  fb_redo: { key: "z", modifiers: ["primary", "shift"] },
};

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
        const live = await connectBridge(params);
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
          } else if (FALLBACK_KEY_MAP[params.controlId]) {
            const spec = FALLBACK_KEY_MAP[params.controlId];
            callHost("host.send_keys", {
              key: spec.key,
              action: "press",
              ...(spec.modifiers ? { modifiers: spec.modifiers } : {}),
            });
          }
        }
        writeStdout({ jsonrpc: "2.0", id, result: {} });
        return;
      }

      const timeoutMs = params.controlId === "render_still" ? 60000 : 8000;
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
      function normalizeNoticeZh(raw) {
        if (typeof raw !== "string" || !raw) return undefined;
        const s = raw.replace(/ · 旋转拨盘.*$/, "").trim();
        if (!s) return undefined;
        if (s === "已挤出选区") return "已挤出";
        if (s.includes("至少一个面")) return "未选面";
        if (s.includes("骨骼")) return "未选骨骼";
        if (s.includes("首次保存路径") || s.includes("未命名新工程")) return "尚未另存";
        if (s.includes("摄像机") || s.includes("未指定相机")) return "无摄像机";
        if (s.includes("多个 Blender 窗口")) return "多窗口冲突";
        if (s.includes("不支持")) return "不支持";
        if (s.startsWith("请先选中") || s.includes("无可聚焦")) return "未选中";
        if (s === "已撤销上一步") return "已撤销";
        if (s === "已到达历史起点") return "无历史";
        if (s === "无可重做步骤") return "无重做";
        if (s === "已完成内插面") return "已内插";
        if (s === "已完成选区倒角") return "已倒角";
        if (s === "已细分选区") return "已细分";
        if (s === "已删除选中元素") return "已删除";
        if (s === "已完成体素重构网格") return "已重构";
        if (s.startsWith("当前帧渲染完成")) return "已渲染";
        const kf = s.match(/第\\s*(-?\\d+)\\s*帧/);
        if (kf) return "关键帧 F" + kf[1];
        return s.replace(/^(?:已选中|已聚焦)\\s+/, "");
      }
      function normalizeNoticeEn(raw) {
        if (typeof raw !== "string" || !raw) return undefined;
        const s = raw.replace(/ · Turn dial.*$/, "").trim();
        if (!s) return undefined;
        if (/faces before insetting/i.test(s)) return "No Face";
        if (/pose bone/i.test(s)) return "No Bone";
        if (/untitled file/i.test(s)) return "Unsaved";
        if (/camera/i.test(s)) return "No Camera";
        if (/Multiple Blender windows/i.test(s)) return "Multi-Window";
        if (/unavailable|supported for Mesh/i.test(s)) return "Unsupported";
        if (/^Select |No selected object/i.test(s)) return "No Selection";
        if (s === "Undid last step") return "Undone";
        if (s === "Nothing to undo") return "No Undo";
        if (s === "Redid step") return "Redone";
        if (s === "Nothing to redo") return "No Redo";
        if (s === "Inset faces") return "Inset";
        if (s === "Beveled selection") return "Beveled";
        if (s === "Subdivided selection") return "Subdivided";
        if (s === "Deleted selected elements") return "Deleted";
        if (s === "Completed Voxel Remesh") return "Remeshed";
        if (s.startsWith("Frame rendered")) return "Rendered";
        const kf = s.match(/at F(-?\\d+)/);
        if (kf) return "Key F" + kf[1];
        return s.replace(/^(?:Selected|Framed)\\s+/, "");
      }
      const cleanNotice = normalizeNoticeZh(res.notice);
      const cleanNoticeEn = normalizeNoticeEn(res.noticeEn);
      writeStdout({
        jsonrpc: "2.0",
        id,
        result: {
          ...(res.surface ? { surface: normalizeBlenderSurface(res.surface) } : {}),
          ...(res.statePatch ? { statePatch: res.statePatch } : {}),
          ...(cleanNotice ? { notice: cleanNotice } : {}),
          ...(cleanNoticeEn ? { noticeEn: cleanNoticeEn } : {}),
        },
      });
      return;
    }

    if (msg.method === "interrupt") {
      if (bridged) {
        await callBridge("invoke", { controlId: "viewport_nav_pad", event: "up" }, 1000).catch(() => {});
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
