/**
 * Managed Blender 4.2+ / 5.x startup bridge script for Orbis Stage (`blender-studio` plugin, ADR-0158).
 *
 * Invariants:
 * - Zero-Idle Tax: when no Stage session is actively connected, only a single daemon thread blocks
 *   in kernel `socket.accept()` on `127.0.0.1:0` with `0` active `bpy.app.timers` (`0.00%` idle CPU).
 * - Loopback + Per-PID `0600` Token Auth + HTTP Header Rejection: prevents local browser CSRF / DNS rebinding.
 * - Lossless Clean Viewport Restore: any `screen_full_area(use_hide_panels=True)` toggled during an active
 *   Stage session is restored automatically on `deactivate` or socket disconnect.
 * - Full Pro Capabilities:
 *   1. Zero-drift 60Hz Phone IMU Crane Director Virtual Camera (`director_imu`) + Live Keyframe Record (`rec_cam_toggle`)
 *   2. Optical `f-stop` Bokeh Rack-Focus (`dof_fstop`) & Focal Length (`lens_mm`)
 *   3. Live Parametric Geometry Growth (`geo_morph` in Showcase) & Dynamic Active-Object Modifier / Geometry Nodes Auto-Sliders
 *   4. Bidirectional Mode-Morphing Studio (`OBJECT`) <-> Touch Sculpt (`SCULPT`) Console
 */

export const ORBIS_BLENDER_BRIDGE_MANAGED_MARKER = "# orbis-managed-blender-stage-bridge: v3";

export const ORBIS_BLENDER_STAGE_BRIDGE_PY = `${ORBIS_BLENDER_BRIDGE_MANAGED_MARKER}
# Auto-managed by Orbis Host for Native Mode (Stage) Blender Studio & Director Console.
# Safe to remove when Orbis Stage Blender plugin is disabled.

from __future__ import annotations

import atexit
import json
import math
import os
import queue
import secrets
import socket
import threading
import time
from pathlib import Path

try:
    import bpy
    from mathutils import Euler, Quaternion, Vector
except Exception:
    bpy = None  # type: ignore


_HTTP_PREFIXES = (
    b"GET ",
    b"POST ",
    b"PUT ",
    b"DELETE ",
    b"HEAD ",
    b"OPTIONS ",
    b"CONNECT ",
    b"PATCH ",
    b"Host:",
)


def _orbis_home_dir() -> Path:
    env_dir = os.environ.get("ORBIS_STATE_DIR", "").strip()
    if env_dir:
        return Path(env_dir)
    return Path.home() / ".orbis"


def _preferred_eevee_engine() -> str:
    try:
        items = [
            it.identifier
            for it in bpy.types.RenderSettings.bl_rna.properties["engine"].enum_items
        ]
        if "BLENDER_EEVEE" in items:
            return "BLENDER_EEVEE"
        if "BLENDER_EEVEE_NEXT" in items:
            return "BLENDER_EEVEE_NEXT"
    except Exception:
        pass
    return "BLENDER_EEVEE"


def _set_bsdf_input(bsdf, names: tuple[str, ...], value) -> None:
    for name in names:
        sock = bsdf.inputs.get(name)
        if sock is not None:
            try:
                sock.default_value = value
                return
            except Exception:
                pass


def _find_primary_view3d():
    if bpy is None or getattr(bpy.context, "window_manager", None) is None:
        return None, None, None, None, None
    wm = bpy.context.window_manager
    best = None
    best_area_px = -1
    for win in wm.windows:
        scr = win.screen
        if scr is None:
            continue
        for area in scr.areas:
            if area.type != "VIEW_3D":
                continue
            win_reg = next((r for r in area.regions if r.type == "WINDOW"), None)
            space = next((s for s in area.spaces if s.type == "VIEW_3D"), None)
            if win_reg is None or space is None:
                continue
            px = int(area.width) * int(area.height)
            if px > best_area_px:
                best_area_px = px
                best = (win, scr, area, win_reg, space)
    if best is not None:
        return best
    return None, None, None, None, None


class OrbisBlenderStageBridge:
    SHOWCASE_SCENE_NAME = "Orbis Studio"
    SHOWCASE_TAG_KEY = "_orbis_studio_showcase"

    def __init__(self) -> None:
        self.pid = os.getpid()
        self.token = secrets.token_hex(32)
        self.run_dir = _orbis_home_dir() / "run"
        self.info_path = self.run_dir / f"blender-bridge-{self.pid}.json"
        self.cmd_queue: "queue.SimpleQueue[tuple[int, dict]]" = queue.SimpleQueue()
        self._timer_scheduled = False
        self._timer_lock = threading.Lock()
        self._conn_lock = threading.Lock()
        self._active_conn: socket.socket | None = None
        self._conn_epoch = 0
        self._owned_fullscreen_screen_name: str | None = None
        self._saved_region_flags: dict[str, bool] = {}
        self._user_origin_scene_name: str | None = None
        self._headless_active_scene_name: str | None = None
        self._base_light_energies: dict[str, float] = {}
        self._light_power_pct: float = 100.0
        self._light_angle_deg: float = 35.0
        self._geo_morph_pct: float = 25.0
        self._imu_active = False
        self._imu_anchor: tuple[str, tuple[float, float, float], float, float, float] | None = None
        self._record_cam_keyframes = False
        self._sculpt_brush_name = "Draw"
        self._dyn_mod_bindings: dict[str, tuple[str, str, str, str | None]] = {}
        self._rendering = False
        self._render_progress: float = 0.0
        self._last_pushed_state: dict = {}
        self._last_surface_sig: str = ""
        self._last_handler_emit_ts = 0.0
        self._handlers_installed = False
        self._load_post_cb = None
        self._server_sock: socket.socket | None = None

    def start(self) -> None:
        if bpy is None:
            return
        try:
            self.run_dir.mkdir(parents=True, exist_ok=True)
            srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            srv.bind(("127.0.0.1", 0))
            srv.listen(4)
            port = srv.getsockname()[1]
            self._server_sock = srv

            payload = json.dumps(
                {
                    "pid": self.pid,
                    "port": port,
                    "token": self.token,
                    "blenderVersion": bpy.app.version_string,
                }
            )
            tmp_path = self.run_dir / f".blender-bridge-{self.pid}.tmp"
            fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(payload)
            os.replace(str(tmp_path), str(self.info_path))
            atexit.register(self.cleanup)

            t = threading.Thread(
                target=self._accept_loop,
                name="OrbisStageBridgeAccept",
                daemon=True,
            )
            t.start()
        except Exception:
            self.cleanup()

    def cleanup(self) -> None:
        try:
            if self.info_path.exists():
                self.info_path.unlink()
        except Exception:
            pass
        try:
            if self._server_sock is not None:
                self._server_sock.close()
        except Exception:
            pass

    def _accept_loop(self) -> None:
        srv = self._server_sock
        if srv is None:
            return
        while True:
            try:
                conn, _addr = srv.accept()
            except Exception:
                break
            t = threading.Thread(
                target=self._client_loop,
                args=(conn,),
                name="OrbisStageBridgeClient",
                daemon=True,
            )
            t.start()

    def _client_loop(self, conn: socket.socket) -> None:
        authed = False
        my_epoch = 0
        buf = b""
        try:
            conn.settimeout(5.0)
            while True:
                chunk = conn.recv(16384)
                if not chunk:
                    break
                buf += chunk
                if not authed and any(buf.lstrip().startswith(p) for p in _HTTP_PREFIXES):
                    return
                if len(buf) > 524288:
                    return
                while b"\\n" in buf:
                    raw_line, buf = buf.split(b"\\n", 1)
                    line = raw_line.strip()
                    if not line:
                        continue
                    if any(line.startswith(p) for p in _HTTP_PREFIXES):
                        return
                    msg = json.loads(line.decode("utf-8"))
                    if not isinstance(msg, dict):
                        return
                    if not authed:
                        if msg.get("method") != "auth" or not secrets.compare_digest(
                            str(msg.get("token", "")), self.token
                        ):
                            return
                        authed = True
                        conn.settimeout(None)
                        with self._conn_lock:
                            if self._active_conn is not None and self._active_conn is not conn:
                                try:
                                    self._active_conn.close()
                                except Exception:
                                    pass
                            self._conn_epoch += 1
                            my_epoch = self._conn_epoch
                            self._active_conn = conn
                        self._send_json(
                            conn,
                            {
                                "id": msg.get("id"),
                                "ok": True,
                                "blenderVersion": bpy.app.version_string if bpy else "",
                            },
                        )
                        continue
                    self._enqueue_main_thread(my_epoch, msg)
        except Exception:
            pass
        finally:
            try:
                conn.close()
            except Exception:
                pass
            if authed and my_epoch > 0:
                self._enqueue_main_thread(
                    my_epoch,
                    {"method": "_socket_closed"},
                )

    def _send_json(self, conn: socket.socket | None, payload: dict) -> None:
        if conn is None:
            return
        try:
            data = (json.dumps(payload, ensure_ascii=False) + "\\n").encode("utf-8")
            conn.sendall(data)
        except Exception:
            pass

    def _emit_to_active(self, epoch: int, payload: dict) -> None:
        with self._conn_lock:
            if epoch != self._conn_epoch or self._active_conn is None:
                return
            conn = self._active_conn
        self._send_json(conn, payload)

    def _enqueue_main_thread(self, epoch: int, msg: dict) -> None:
        self.cmd_queue.put((epoch, msg))
        with self._timer_lock:
            if self._timer_scheduled or bpy is None:
                return
            self._timer_scheduled = True
            try:
                bpy.app.timers.register(self._drain_on_main_thread, first_interval=0.0)
            except Exception:
                self._timer_scheduled = False

    def _drain_on_main_thread(self):
        with self._timer_lock:
            self._timer_scheduled = False
        processed = 0
        while processed < 32:
            try:
                epoch, msg = self.cmd_queue.get_nowait()
            except queue.Empty:
                break
            processed += 1
            self._handle_main_message(epoch, msg)
        if not self.cmd_queue.empty():
            with self._timer_lock:
                if not self._timer_scheduled:
                    self._timer_scheduled = True
                    return 0.005
        return None

    def _handle_main_message(self, epoch: int, msg: dict) -> None:
        method = msg.get("method")
        req_id = msg.get("id")

        with self._conn_lock:
            is_current = epoch == self._conn_epoch

        if method == "_socket_closed":
            if is_current:
                with self._conn_lock:
                    self._active_conn = None
                self._imu_active = False
                self._imu_anchor = None
                self._uninstall_handlers()
                self._restore_clean_viewport_if_owned()
            return

        if not is_current:
            return

        try:
            if method == "activate":
                params = msg.get("params") or {}
                if params.get("autoCleanViewport", True):
                    self._set_clean_viewport(True, record_ownership=True)
                self._install_handlers()
                surface = self.build_surface()
                state = self.collect_state()
                self._last_pushed_state = dict(state)
                self._emit_to_active(
                    epoch,
                    {"id": req_id, "ok": True, "surface": surface, "state": state},
                )
            elif method == "invoke":
                params = msg.get("params") or {}
                res = self.handle_invoke(
                    epoch,
                    str(params.get("controlId", "")),
                    str(params.get("event", "tap")),
                    params.get("value"),
                    params.get("imu"),
                )
                self._emit_to_active(epoch, {"id": req_id, "ok": True, **res})
            elif method == "deactivate":
                self._imu_active = False
                self._imu_anchor = None
                self._uninstall_handlers()
                self._restore_clean_viewport_if_owned()
                self._emit_to_active(epoch, {"id": req_id, "ok": True})
        except Exception as exc:
            self._emit_to_active(
                epoch,
                {"id": req_id, "ok": False, "error": str(exc)[:300]},
            )

    # ── Clean Viewport Management ──

    def _set_clean_viewport(self, enabled: bool, record_ownership: bool = False) -> bool:
        win, scr, area, reg, space = _find_primary_view3d()
        if win is None or scr is None or area is None or reg is None or space is None:
            return False
        is_full = bool(getattr(scr, "show_fullscreen", False))
        if enabled:
            if not self._saved_region_flags:
                self._saved_region_flags = {
                    "show_region_ui": bool(getattr(space, "show_region_ui", False)),
                    "show_region_toolbar": bool(getattr(space, "show_region_toolbar", False)),
                }
            for prop in ("show_region_ui", "show_region_toolbar"):
                if hasattr(space, prop):
                    try:
                        setattr(space, prop, False)
                    except Exception:
                        pass
            if not is_full:
                try:
                    with bpy.context.temp_override(
                        window=win, screen=scr, area=area, region=reg
                    ):
                        bpy.ops.screen.screen_full_area(use_hide_panels=True)
                    if record_ownership or self._owned_fullscreen_screen_name is None:
                        self._owned_fullscreen_screen_name = win.screen.name
                except Exception:
                    pass
        else:
            if is_full and self._owned_fullscreen_screen_name is not None:
                try:
                    with bpy.context.temp_override(
                        window=win, screen=scr, area=area, region=reg
                    ):
                        bpy.ops.screen.screen_full_area(use_hide_panels=True)
                except Exception:
                    pass
            self._owned_fullscreen_screen_name = None
            win2, _scr2, _area2, _reg2, space2 = _find_primary_view3d()
            target_space = space2 or space
            for prop, val in self._saved_region_flags.items():
                if hasattr(target_space, prop):
                    try:
                        setattr(target_space, prop, val)
                    except Exception:
                        pass
            self._saved_region_flags.clear()
        return True

    def _restore_clean_viewport_if_owned(self) -> None:
        if self._owned_fullscreen_screen_name is not None or self._saved_region_flags:
            self._set_clean_viewport(False)

    # ── Event-Driven Blender State Watchers (Active Session Only) ──

    def _install_handlers(self) -> None:
        if bpy is None:
            return
        self._handlers_installed = True
        if self._on_scene_change not in bpy.app.handlers.frame_change_post:
            bpy.app.handlers.frame_change_post.append(self._on_scene_change)
        if self._on_depsgraph_change not in bpy.app.handlers.depsgraph_update_post:
            bpy.app.handlers.depsgraph_update_post.append(self._on_depsgraph_change)
        if self._load_post_cb is None:
            bridge_ref = self

            @bpy.app.handlers.persistent
            def _orbis_load_post(*_args) -> None:
                bridge_ref._on_blend_file_loaded()

            self._load_post_cb = _orbis_load_post
        if self._load_post_cb not in bpy.app.handlers.load_post:
            bpy.app.handlers.load_post.append(self._load_post_cb)

    def _uninstall_handlers(self) -> None:
        if not self._handlers_installed or bpy is None:
            return
        self._handlers_installed = False
        pairs = [
            (bpy.app.handlers.frame_change_post, self._on_scene_change),
            (bpy.app.handlers.depsgraph_update_post, self._on_depsgraph_change),
        ]
        if self._load_post_cb is not None:
            pairs.append((bpy.app.handlers.load_post, self._load_post_cb))
        for lst, fn in pairs:
            while fn in lst:
                lst.remove(fn)

    def _on_blend_file_loaded(self) -> None:
        if not self._handlers_installed or bpy is None:
            return
        self._owned_fullscreen_screen_name = None
        self._saved_region_flags.clear()
        self._user_origin_scene_name = None
        self._headless_active_scene_name = None
        self._base_light_energies.clear()
        self._dyn_mod_bindings.clear()
        self._imu_active = False
        self._imu_anchor = None
        self._record_cam_keyframes = False
        self._last_surface_sig = ""
        self._last_pushed_state.clear()
        if self._on_scene_change not in bpy.app.handlers.frame_change_post:
            bpy.app.handlers.frame_change_post.append(self._on_scene_change)
        if self._on_depsgraph_change not in bpy.app.handlers.depsgraph_update_post:
            bpy.app.handlers.depsgraph_update_post.append(self._on_depsgraph_change)
        self._last_handler_emit_ts = 0.0
        self._maybe_push_live_diff(min_interval=0.0)

    def _on_scene_change(self, *_args) -> None:
        self._maybe_push_live_diff(min_interval=0.08)

    def _on_depsgraph_change(self, *_args) -> None:
        self._maybe_push_live_diff(min_interval=0.06)

    def _maybe_push_live_diff(self, min_interval: float) -> None:
        now = time.monotonic()
        if now - self._last_handler_emit_ts < min_interval:
            return
        with self._conn_lock:
            epoch = self._conn_epoch
            has_conn = self._active_conn is not None
        if not has_conn:
            return
        self._last_handler_emit_ts = now
        sig = self._surface_signature()
        if sig != self._last_surface_sig:
            surface = self.build_surface()
            state = self.collect_state()
            self._last_pushed_state = dict(state)
            self._emit_to_active(
                epoch,
                {"method": "surface.updated", "surface": surface, "state": state},
            )
            return
        next_state = self.collect_state()
        patch = {
            k: v
            for k, v in next_state.items()
            if self._last_pushed_state.get(k) != v
        }
        if patch:
            self._last_pushed_state.update(patch)
            self._emit_to_active(epoch, {"method": "state.patch", "patch": patch})

    # ── Scene, Active Object, Modifier & Mode Introspection ──

    def _active_scene(self):
        win, _scr, _area, _reg, _space = _find_primary_view3d()
        if win is not None and win.scene is not None:
            return win.scene
        if (
            self._headless_active_scene_name is not None
            and self._headless_active_scene_name in bpy.data.scenes
        ):
            return bpy.data.scenes[self._headless_active_scene_name]
        return bpy.context.scene

    def _active_view_layer(self, scene):
        win, _scr, _area, _reg, _space = _find_primary_view3d()
        if win is not None and win.view_layer is not None and win.scene == scene:
            return win.view_layer
        if scene.view_layers:
            return scene.view_layers[0]
        return bpy.context.view_layer

    def _active_object(self, scene):
        vl = self._active_view_layer(scene)
        obj = getattr(vl, "objects", None).active if vl is not None else None
        if obj is not None and obj.name in scene.objects:
            return obj
        meshes = [o for o in scene.objects if o.type == "MESH"]
        return meshes[0] if meshes else None

    def _current_work_mode(self, scene) -> str:
        obj = self._active_object(scene)
        if obj is not None and getattr(obj, "mode", "OBJECT") == "SCULPT":
            return "SCULPT"
        return "OBJECT"

    def _list_scene_cameras(self, scene) -> list:
        cams = [obj for obj in scene.objects if obj.type == "CAMERA"]
        cams.sort(key=lambda o: o.name)
        return cams[:3]

    def _discover_dynamic_modifiers(self, scene) -> tuple[list[dict], dict[str, tuple[str, str, str, str | None]]]:
        if bool(scene.get(self.SHOWCASE_TAG_KEY)):
            return [], {}
        obj = self._active_object(scene)
        if obj is None or obj.type != "MESH":
            return [], {}
        controls: list[dict] = []
        bindings: dict[str, tuple[str, str, str, str | None]] = {}

        for mod in obj.modifiers:
            if len(controls) >= 2:
                break
            cid = f"dyn_mod_{len(controls)}"
            mtype = mod.type
            if mtype == "SUBSURF":
                controls.append({
                    "kind": "slider",
                    "id": cid,
                    "label": f"{mod.name[:10]} 细分",
                    "labelEn": f"{mod.name[:10]} Subdiv",
                    "icon": "square.grid.3x3.topleft.filled",
                    "min": 0,
                    "max": 5,
                    "step": 1,
                    "precision": 0,
                })
                bindings[cid] = (obj.name, mod.name, "PROP", "levels")
            elif mtype == "BEVEL":
                controls.append({
                    "kind": "slider",
                    "id": cid,
                    "label": f"{mod.name[:10]} 倒角",
                    "labelEn": f"{mod.name[:10]} Bevel",
                    "icon": "cube",
                    "min": 0.0,
                    "max": 0.25,
                    "step": 0.005,
                    "precision": 2,
                })
                bindings[cid] = (obj.name, mod.name, "PROP", "width")
            elif mtype == "SIMPLE_DEFORM":
                controls.append({
                    "kind": "slider",
                    "id": cid,
                    "label": f"{mod.name[:10]} 扭转",
                    "labelEn": f"{mod.name[:10]} Deform",
                    "icon": "tornado",
                    "min": -180,
                    "max": 180,
                    "step": 2,
                    "unit": "°",
                    "precision": 0,
                })
                bindings[cid] = (obj.name, mod.name, "RAD_DEG", "angle")
            elif mtype == "ARRAY":
                controls.append({
                    "kind": "slider",
                    "id": cid,
                    "label": f"{mod.name[:10]} 阵列",
                    "labelEn": f"{mod.name[:10]} Count",
                    "icon": "square.stack.3d.forward.dottedline",
                    "min": 1,
                    "max": 24,
                    "step": 1,
                    "precision": 0,
                })
                bindings[cid] = (obj.name, mod.name, "PROP", "count")
            elif mtype in ("SOLIDIFY", "WIREFRAME"):
                controls.append({
                    "kind": "slider",
                    "id": cid,
                    "label": f"{mod.name[:10]} 厚度",
                    "labelEn": f"{mod.name[:10]} Thickness",
                    "icon": "square.3.layers.3d",
                    "min": 0.0,
                    "max": 0.3,
                    "step": 0.005,
                    "precision": 2,
                })
                bindings[cid] = (obj.name, mod.name, "PROP", "thickness")
            elif mtype == "DISPLACE":
                controls.append({
                    "kind": "slider",
                    "id": cid,
                    "label": f"{mod.name[:10]} 置换",
                    "labelEn": f"{mod.name[:10]} Displace",
                    "icon": "waveform.path.ecg",
                    "min": -2.0,
                    "max": 2.0,
                    "step": 0.05,
                    "precision": 2,
                })
                bindings[cid] = (obj.name, mod.name, "PROP", "strength")
            elif mtype == "NODES" and getattr(mod, "node_group", None) is not None:
                iface = getattr(mod.node_group, "interface", None)
                items = getattr(iface, "items_tree", []) if iface is not None else []
                for item in items:
                    if len(controls) >= 2:
                        break
                    if getattr(item, "item_type", "") != "SOCKET" or getattr(item, "in_out", "") != "INPUT":
                        continue
                    stype = getattr(item, "socket_type", "")
                    ident = getattr(item, "identifier", "")
                    if not ident or ident not in mod:
                        continue
                    if stype not in ("NodeSocketFloat", "NodeSocketInt"):
                        continue
                    sub_cid = f"dyn_mod_{len(controls)}"
                    is_int = stype == "NodeSocketInt"
                    raw_min = getattr(item, "min_value", 0.0)
                    raw_max = getattr(item, "max_value", 10.0)
                    lo = float(max(-100.0, raw_min)) if math.isfinite(raw_min) else 0.0
                    hi = float(min(100.0, raw_max)) if math.isfinite(raw_max) else 10.0
                    if hi <= lo:
                        lo, hi = 0.0, 10.0
                    controls.append({
                        "kind": "slider",
                        "id": sub_cid,
                        "label": str(getattr(item, "name", ident))[:14],
                        "labelEn": str(getattr(item, "name", ident))[:14],
                        "icon": "point.3.connected.trianglepath.dotted",
                        "min": round(lo, 2),
                        "max": round(hi, 2),
                        "step": 1 if is_int else round(max(0.01, (hi - lo) / 100.0), 2),
                        "precision": 0 if is_int else 2,
                    })
                    bindings[sub_cid] = (obj.name, mod.name, "GN_INT" if is_int else "GN_FLOAT", ident)

        return controls, bindings

    def _read_dynamic_modifier_value(self, scene, binding: tuple[str, str, str, str | None]) -> float:
        obj_name, mod_name, kind, key = binding
        obj = scene.objects.get(obj_name)
        if obj is None or key is None:
            return 0.0
        mod = obj.modifiers.get(mod_name)
        if mod is None:
            return 0.0
        try:
            if kind == "RAD_DEG":
                return round(math.degrees(float(getattr(mod, key, 0.0))))
            if kind in ("GN_INT", "GN_FLOAT"):
                return float(mod[key])
            return float(getattr(mod, key, 0.0))
        except Exception:
            return 0.0

    def _write_dynamic_modifier_value(self, scene, binding: tuple[str, str, str, str | None], val: float) -> None:
        obj_name, mod_name, kind, key = binding
        obj = scene.objects.get(obj_name)
        if obj is None or key is None:
            return
        mod = obj.modifiers.get(mod_name)
        if mod is None:
            return
        try:
            if kind == "RAD_DEG":
                setattr(mod, key, math.radians(val))
            elif kind == "GN_INT":
                mod[key] = int(round(val))
                obj.update_tag()
            elif kind == "GN_FLOAT":
                mod[key] = float(val)
                obj.update_tag()
            else:
                cur = getattr(mod, key, 0.0)
                setattr(mod, key, int(round(val)) if isinstance(cur, int) else float(val))
        except Exception:
            pass

    def _surface_signature(self) -> str:
        scene = self._active_scene()
        mode = self._current_work_mode(scene)
        cams = "|".join(c.name for c in self._list_scene_cameras(scene))
        in_showcase = "1" if bool(scene.get(self.SHOWCASE_TAG_KEY)) else "0"
        dyn_ctrls, dyn_bindings = self._discover_dynamic_modifiers(scene)
        mod_sig = "|".join(
            f"{c['id']}:{c['label']}:{dyn_bindings.get(c['id'])}" for c in dyn_ctrls
        )
        return f"{scene.name}#{in_showcase}#{mode}#{cams}#{mod_sig}"

    def _camera_short_label(self, cam_obj, idx: int) -> tuple[str, str]:
        meta_zh = cam_obj.get("_orbis_label_zh")
        meta_en = cam_obj.get("_orbis_label_en")
        if isinstance(meta_zh, str) and isinstance(meta_en, str):
            return meta_zh, meta_en
        raw = cam_obj.name
        short = raw[:8] if len(raw) > 8 else raw
        return (short or f"机位{idx + 1}", short or f"Cam {idx + 1}")

    def build_surface(self) -> dict:
        scene = self._active_scene()
        mode = self._current_work_mode(scene)
        cams = self._list_scene_cameras(scene)
        in_showcase = bool(scene.get(self.SHOWCASE_TAG_KEY))
        dyn_ctrls, dyn_bindings = self._discover_dynamic_modifiers(scene)
        self._dyn_mod_bindings = dyn_bindings
        self._last_surface_sig = self._surface_signature()

        if mode == "SCULPT":
            sections: list[dict] = [
                {
                    "id": "mode_bar",
                    "title": "工作台模式与雕刻笔刷",
                    "titleEn": "Workspace & Sculpt Brush",
                    "controls": [
                        {
                            "kind": "segmented",
                            "id": "work_mode",
                            "options": [
                                {"id": "OBJECT", "label": "导演光影", "labelEn": "Director"},
                                {"id": "SCULPT", "label": "触屏雕刻", "labelEn": "Sculpt"},
                            ],
                        },
                        {
                            "kind": "segmented",
                            "id": "sculpt_brush",
                            "options": [
                                {"id": "Draw", "label": "标准", "labelEn": "Draw"},
                                {"id": "Clay Strips", "label": "粘土", "labelEn": "Clay"},
                                {"id": "Grab", "label": "抓移", "labelEn": "Grab"},
                                {"id": "Smooth", "label": "平滑", "labelEn": "Smooth"},
                            ],
                        },
                    ],
                },
                {
                    "id": "sculpt_params",
                    "title": "触控笔刷与对称",
                    "titleEn": "Brush Dynamics & Symmetry",
                    "controls": [
                        {
                            "kind": "slider",
                            "id": "sculpt_size",
                            "label": "笔刷半径",
                            "labelEn": "Brush Radius",
                            "icon": "circle.dashed",
                            "min": 10,
                            "max": 220,
                            "step": 2,
                            "unit": "px",
                            "precision": 0,
                        },
                        {
                            "kind": "slider",
                            "id": "sculpt_strength",
                            "label": "雕刻力度",
                            "labelEn": "Brush Strength",
                            "icon": "scribble.variable",
                            "min": 5,
                            "max": 100,
                            "step": 1,
                            "unit": "%",
                            "precision": 0,
                        },
                        {
                            "kind": "button",
                            "id": "sculpt_sym_x",
                            "label": "X 轴镜像对称",
                            "labelEn": "X Symmetry",
                            "icon": "arrow.left.and.right.righttriangle.left.righttriangle.right",
                            "behavior": "toggle",
                        },
                        {
                            "kind": "button",
                            "id": "sculpt_subdiv",
                            "label": "加密雕刻细分",
                            "labelEn": "Subdivide Clay",
                            "icon": "sparkles",
                            "behavior": "tap",
                            "tone": "accent",
                        },
                        {
                            "kind": "button",
                            "id": "clean_viewport",
                            "label": "纯净视口",
                            "labelEn": "Clean View",
                            "icon": "arrow.up.left.and.arrow.down.right",
                            "behavior": "toggle",
                        },
                        {
                            "kind": "button",
                            "id": "wire_overlay",
                            "label": "线框叠加",
                            "labelEn": "Wireframe",
                            "icon": "square.grid.3x3",
                            "behavior": "toggle",
                        },
                    ],
                },
            ]
            pinned = ["sculpt_sym_x", "sculpt_subdiv", "clean_viewport", "wire_overlay"]
        else:
            cam_options = [
                {"id": "FREE", "label": "自由", "labelEn": "Free"},
            ]
            for idx, cam in enumerate(cams):
                zh, en = self._camera_short_label(cam, idx)
                cam_options.append(
                    {
                        "id": f"CAM:{cam.name}",
                        "label": zh,
                        "labelEn": en,
                    }
                )

            morph_controls: list[dict] = []
            if in_showcase:
                morph_controls.append({
                    "kind": "slider",
                    "id": "geo_morph",
                    "label": "几何生长变形",
                    "labelEn": "Geometry Morph",
                    "icon": "point.3.connected.trianglepath.dotted",
                    "min": 0,
                    "max": 100,
                    "step": 1,
                    "unit": "%",
                    "precision": 0,
                })
            else:
                morph_controls.extend(dyn_ctrls)

            sections = [
                {
                    "id": "director_rig",
                    "title": "体感虚拟摄影机与模式",
                    "titleEn": "Gyro Virtual Camera & Mode",
                    "controls": [
                        {
                            "kind": "segmented",
                            "id": "work_mode",
                            "options": [
                                {"id": "OBJECT", "label": "导演光影", "labelEn": "Director"},
                                {"id": "SCULPT", "label": "触屏雕刻", "labelEn": "Sculpt"},
                            ],
                        },
                        {
                            "kind": "imu",
                            "id": "director_imu",
                            "label": "按住体感摇臂运镜",
                            "labelEn": "Hold for Gyro Director Cam",
                            "icon": "gyroscope",
                            "tone": "accent",
                            "wide": True,
                            "hint": "按住倾斜手机实时走位 · 亦可触控划动",
                            "hintEn": "Hold & tilt phone in 3D · or drag pad",
                        },
                        {
                            "kind": "segmented",
                            "id": "shading",
                            "options": [
                                {"id": "WIREFRAME", "label": "线框", "labelEn": "Wire"},
                                {"id": "SOLID", "label": "白模", "labelEn": "Solid"},
                                {"id": "MATERIAL", "label": "材质", "labelEn": "Material"},
                                {"id": "RENDERED", "label": "光影", "labelEn": "Rendered"},
                            ],
                        },
                        *(
                            [
                                {
                                    "kind": "segmented",
                                    "id": "camera",
                                    "options": cam_options,
                                }
                            ]
                            if len(cam_options) >= 2
                            else []
                        ),
                    ],
                },
                {
                    "id": "optics_geometry",
                    "title": "光学景深、光影与几何生长",
                    "titleEn": "Optics, Bokeh & Geometry Growth",
                    "controls": [
                        *morph_controls,
                        {
                            "kind": "slider",
                            "id": "dof_fstop",
                            "label": "光圈景深虚化",
                            "labelEn": "Aperture Bokeh",
                            "icon": "camera.aperture",
                            "min": 0.8,
                            "max": 16.0,
                            "step": 0.2,
                            "unit": "f/",
                            "precision": 1,
                        },
                        {
                            "kind": "slider",
                            "id": "lens_mm",
                            "label": "镜头焦距",
                            "labelEn": "Focal Length",
                            "icon": "viewfinder",
                            "min": 18,
                            "max": 150,
                            "step": 1,
                            "unit": "mm",
                            "precision": 0,
                        },
                        {
                            "kind": "slider",
                            "id": "light_angle",
                            "label": "主光环绕",
                            "labelEn": "Key Light Orbit",
                            "icon": "sun.max",
                            "min": 0,
                            "max": 360,
                            "step": 1,
                            "unit": "°",
                            "precision": 0,
                        },
                        {
                            "kind": "slider",
                            "id": "light_power",
                            "label": "光影能量",
                            "labelEn": "Light Power",
                            "icon": "bolt.fill",
                            "min": 10,
                            "max": 250,
                            "step": 5,
                            "unit": "%",
                            "precision": 0,
                        },
                    ],
                },
                {
                    "id": "motion_render",
                    "title": "时间轴飞梭与高清出图",
                    "titleEn": "Timeline & HQ Render",
                    "controls": [
                        {
                            "kind": "scrub",
                            "id": "timeline_scrub",
                            "label": "时间轴搓帧",
                            "labelEn": "Timeline Scrub",
                            "icon": "film",
                            "unit": "f",
                        },
                        {
                            "kind": "button",
                            "id": "play_toggle",
                            "label": "环绕播放",
                            "labelEn": "Play",
                            "icon": "play.fill",
                            "behavior": "toggle",
                        },
                        {
                            "kind": "button",
                            "id": "rec_cam_toggle",
                            "label": "实拍录运镜",
                            "labelEn": "Rec Cam Keys",
                            "icon": "record.circle",
                            "behavior": "toggle",
                        },
                        {
                            "kind": "button",
                            "id": "clean_viewport",
                            "label": "纯净视口",
                            "labelEn": "Clean View",
                            "icon": "arrow.up.left.and.arrow.down.right",
                            "behavior": "toggle",
                        },
                        {
                            "kind": "button",
                            "id": "render_hq",
                            "label": "高清出图",
                            "labelEn": "HQ Render",
                            "icon": "sparkles.rectangle.stack",
                            "behavior": "tap",
                            "tone": "accent",
                        },
                    ],
                },
            ]
            pinned = ["play_toggle", "rec_cam_toggle", "clean_viewport", "render_hq"]

        return {
            "pluginId": "blender-studio",
            "title": "Blender 3D 体感导演台",
            "titleEn": "Blender 3D Director",
            "shortTitle": "导演台",
            "shortTitleEn": "Director",
            "icon": "cube.transparent",
            "status": {
                "id": "studio_status",
                "actionId": "showcase_action",
                "actionLabel": "光影展台",
                "actionLabelEn": "Showcase",
                "actionIcon": "sparkles",
            },
            "sections": sections,
            "pinnedIds": pinned,
        }

    def _sculpt_paint_settings(self, scene):
        ts = getattr(scene, "tool_settings", None)
        sculpt = getattr(ts, "sculpt", None) if ts is not None else None
        ups = getattr(sculpt, "unified_paint_settings", None) if sculpt is not None else None
        if ups is None and ts is not None:
            ups = getattr(ts, "unified_paint_settings", None)
        return sculpt, ups

    def collect_state(self) -> dict:
        scene = self._active_scene()
        mode = self._current_work_mode(scene)
        win, scr, _area, _reg, space = _find_primary_view3d()

        shading_type = "SOLID"
        is_clean = False
        wire_on = False
        is_playing = False
        cam_sel = "FREE"
        lens_val = 50.0
        fstop_val = 2.4

        if scr is not None:
            is_clean = bool(getattr(scr, "show_fullscreen", False))
            is_playing = bool(getattr(scr, "is_animation_playing", False))

        active_cam = scene.camera
        if active_cam is not None and getattr(active_cam, "data", None) is not None:
            dof = getattr(active_cam.data, "dof", None)
            if dof is not None:
                fstop_val = float(getattr(dof, "aperture_fstop", 2.4))

        if space is not None:
            try:
                shading_type = str(space.shading.type)
            except Exception:
                pass
            try:
                wire_on = bool(
                    space.overlay.show_overlays and space.overlay.show_wireframes
                )
            except Exception:
                pass
            r3d = getattr(space, "region_3d", None)
            if (
                r3d is not None
                and getattr(r3d, "view_perspective", "") == "CAMERA"
                and active_cam is not None
            ):
                cam_sel = f"CAM:{active_cam.name}"
                lens_val = float(getattr(active_cam.data, "lens", 50.0))
            else:
                lens_val = float(getattr(space, "lens", 50.0))
        elif active_cam is not None:
            cam_sel = f"CAM:{active_cam.name}"
            lens_val = float(getattr(active_cam.data, "lens", 50.0))

        rig = scene.objects.get("OrbisLightRig")
        if rig is not None:
            deg = math.degrees(float(rig.rotation_euler.z)) % 360.0
            self._light_angle_deg = deg

        in_showcase = bool(scene.get(self.SHOWCASE_TAG_KEY))
        if in_showcase and "_orbis_geo_morph" in scene:
            try:
                self._geo_morph_pct = float(scene["_orbis_geo_morph"])
            except Exception:
                pass

        can_return = (
            in_showcase
            and self._user_origin_scene_name is not None
            and self._user_origin_scene_name in bpy.data.scenes
            and self._user_origin_scene_name != scene.name
        )

        if self._rendering:
            pct = int(round(self._render_progress * 100))
            status_zh = f"高清渲染中 {pct}%"
            status_en = f"Rendering HQ {pct}%"
            tone = "accent"
            progress = max(0.05, min(1.0, self._render_progress))
        elif self._imu_active:
            rec_tag_zh = " · 正在录帧" if self._record_cam_keyframes else ""
            rec_tag_en = " · REC" if self._record_cam_keyframes else ""
            status_zh = f"体感摇臂运镜中{rec_tag_zh} · 帧 {int(scene.frame_current)}"
            status_en = f"Gyro Crane Live{rec_tag_en} · F{int(scene.frame_current)}"
            tone = "live"
            progress = None
        elif mode == "SCULPT":
            active_obj = self._active_object(scene)
            vcount = len(active_obj.data.vertices) if active_obj and active_obj.type == "MESH" else 0
            status_zh = f"触屏雕刻 · {self._sculpt_brush_name} ({vcount} 顶点)"
            status_en = f"Touch Sculpt · {self._sculpt_brush_name} ({vcount} verts)"
            tone = "accent"
            progress = None
        else:
            shading_names_zh = {
                "WIREFRAME": "线框透视",
                "SOLID": "白瓷素模",
                "MATERIAL": "材质预览",
                "RENDERED": "实时光影",
            }
            shading_names_en = {
                "WIREFRAME": "Wireframe",
                "SOLID": "Solid Clay",
                "MATERIAL": "Material",
                "RENDERED": "Raytraced Live",
            }
            szh = shading_names_zh.get(shading_type, shading_type)
            sen = shading_names_en.get(shading_type, shading_type)
            f_cur = int(scene.frame_current)
            f_end = int(scene.frame_end)
            status_zh = f"{szh} · 帧 {f_cur}/{f_end}"
            status_en = f"{sen} · Frame {f_cur}/{f_end}"
            tone = "live" if is_playing else "neutral"
            progress = None

        if can_return:
            act_zh, act_en, act_icon = "返回原工程", "Back to Project", "arrow.uturn.backward"
        elif in_showcase:
            act_zh, act_en, act_icon = "重置展台", "Reset Studio", "sparkles"
        else:
            act_zh, act_en, act_icon = "光影展台", "Showcase", "sparkles"

        status_obj: dict = {
            "text": status_zh,
            "textEn": status_en,
            "tone": tone,
            "actionLabel": act_zh,
            "actionLabelEn": act_en,
            "actionIcon": act_icon,
        }
        if progress is not None:
            status_obj["progress"] = progress

        sculpt_settings, ups = self._sculpt_paint_settings(scene)
        brush_obj = getattr(sculpt_settings, "brush", None) if sculpt_settings is not None else None
        if brush_obj is not None and getattr(brush_obj, "name", "") in ("Draw", "Clay Strips", "Grab", "Smooth"):
            self._sculpt_brush_name = brush_obj.name
        sculpt_size = int(round(float(getattr(ups, "size", 65)))) if ups is not None else 65
        sculpt_strength = int(round(float(getattr(ups, "strength", 0.55)) * 100.0)) if ups is not None else 55
        sculpt_sym_x = bool(getattr(sculpt_settings, "use_symmetry_x", True)) if sculpt_settings is not None else True

        out_state: dict = {
            "studio_status": status_obj,
            "work_mode": mode,
            "director_imu": self._imu_active,
            "shading": shading_type,
            "camera": cam_sel,
            "geo_morph": round(max(0.0, min(100.0, self._geo_morph_pct))),
            "dof_fstop": round(max(0.8, min(16.0, fstop_val)), 1),
            "lens_mm": round(max(18.0, min(150.0, lens_val))),
            "light_angle": round(self._light_angle_deg),
            "light_power": round(self._light_power_pct),
            "timeline_scrub": int(scene.frame_current),
            "play_toggle": is_playing,
            "rec_cam_toggle": self._record_cam_keyframes,
            "clean_viewport": is_clean,
            "wire_overlay": wire_on,
            "render_hq": self._rendering,
            "sculpt_brush": self._sculpt_brush_name,
            "sculpt_size": max(10, min(220, sculpt_size)),
            "sculpt_strength": max(5, min(100, sculpt_strength)),
            "sculpt_sym_x": sculpt_sym_x,
        }
        for cid, binding in self._dyn_mod_bindings.items():
            out_state[cid] = round(self._read_dynamic_modifier_value(scene, binding), 2)
        return out_state

    # ── Control Action Execution ──

    def handle_invoke(self, epoch: int, control_id: str, event: str, value, imu=None) -> dict:
        scene = self._active_scene()
        win, scr, area, reg, space = _find_primary_view3d()
        notice_zh: str | None = None
        notice_en: str | None = None
        surface_changed = False
        rendered_path: str | None = None

        if control_id == "showcase_action" and event == "tap":
            in_showcase = bool(scene.get(self.SHOWCASE_TAG_KEY))
            if (
                in_showcase
                and self._user_origin_scene_name
                and self._user_origin_scene_name in bpy.data.scenes
                and self._user_origin_scene_name != scene.name
            ):
                self._switch_object_mode(scene, "OBJECT")
                orig = bpy.data.scenes[self._user_origin_scene_name]
                if win is not None:
                    win.scene = orig
                else:
                    self._headless_active_scene_name = orig.name
                self._user_origin_scene_name = None
                surface_changed = True
                notice_zh, notice_en = "已切回原工程场景", "Restored original project scene"
            else:
                self._switch_object_mode(scene, "OBJECT")
                existing_owned = next(
                    (
                        sc
                        for sc in bpy.data.scenes
                        if bool(sc.get(self.SHOWCASE_TAG_KEY))
                        and sc.objects.get("Orbis_Crystal_Core") is not None
                    ),
                    None,
                )
                if not in_showcase and existing_owned is not None:
                    self._user_origin_scene_name = scene.name
                    if win is not None:
                        win.scene = existing_owned
                    else:
                        self._headless_active_scene_name = existing_owned.name
                    surface_changed = True
                    notice_zh, notice_en = "已进入虹彩钛金 3D 体感展台", "Entered Kinetic Iridescent Studio"
                else:
                    self.build_or_reset_showcase()
                    surface_changed = True
                    notice_zh, notice_en = "已载入虹彩钛金 3D 体感展台", "Loaded Kinetic Iridescent Studio"

        elif control_id == "work_mode" and isinstance(value, str) and value in ("OBJECT", "SCULPT"):
            if self._switch_object_mode(scene, value):
                surface_changed = True
                if value == "SCULPT":
                    notice_zh, notice_en = "已进入触屏雕刻模式 · 直接在画布手指塑形", "Touch Sculpt Ready · Carve directly on viewport"
                else:
                    notice_zh, notice_en = "已切回 3D 导演光影台", "Switched to 3D Director Studio"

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

        elif control_id == "rec_cam_toggle" and event == "tap":
            self._record_cam_keyframes = not self._record_cam_keyframes
            notice_zh = "已开启运镜实拍录帧 · 按住体感运镜即写入时间轴" if self._record_cam_keyframes else "已关闭运镜录帧"
            notice_en = "Live Camera Keyframe Recording armed" if self._record_cam_keyframes else "Camera Recording disarmed"

        elif control_id == "shading" and isinstance(value, str):
            if space is not None and value in ("WIREFRAME", "SOLID", "MATERIAL", "RENDERED"):
                space.shading.type = value

        elif control_id == "camera" and isinstance(value, str):
            r3d = getattr(space, "region_3d", None) if space is not None else None
            if value == "FREE":
                if r3d is not None:
                    r3d.view_perspective = "PERSP"
            elif value.startswith("CAM:"):
                cam_name = value[4:]
                cam_obj = scene.objects.get(cam_name)
                if cam_obj is not None and cam_obj.type == "CAMERA":
                    scene.camera = cam_obj
                    if r3d is not None:
                        r3d.view_perspective = "CAMERA"

        elif control_id == "geo_morph" and isinstance(value, (int, float)):
            pct = max(0.0, min(100.0, float(value)))
            self._geo_morph_pct = pct
            self._apply_showcase_morph(scene, pct)

        elif control_id in self._dyn_mod_bindings and isinstance(value, (int, float)):
            self._write_dynamic_modifier_value(scene, self._dyn_mod_bindings[control_id], float(value))

        elif control_id == "dof_fstop" and isinstance(value, (int, float)):
            fstop = max(0.8, min(16.0, float(value)))
            cam = self._ensure_director_camera(scene, space)
            if cam is not None and cam.data is not None:
                cam.data.dof.use_dof = True
                cam.data.dof.aperture_fstop = fstop
                if cam.data.dof.focus_object is None and cam.data.dof.focus_distance <= 0.05:
                    piv = self._resolve_camera_focus_pivot(scene, cam)
                    cam.data.dof.focus_distance = max(0.5, (cam.location - Vector(piv)).length)

        elif control_id == "light_angle" and isinstance(value, (int, float)):
            deg = float(value) % 360.0
            self._light_angle_deg = deg
            self._apply_light_orbit(scene, deg)

        elif control_id == "light_power" and isinstance(value, (int, float)):
            pct = max(10.0, min(250.0, float(value)))
            self._light_power_pct = pct
            self._apply_light_power(scene, pct)

        elif control_id == "lens_mm" and isinstance(value, (int, float)):
            mm = max(18.0, min(150.0, float(value)))
            r3d = getattr(space, "region_3d", None) if space is not None else None
            if (
                r3d is not None
                and getattr(r3d, "view_perspective", "") == "CAMERA"
                and scene.camera is not None
            ):
                scene.camera.data.lens = mm
            elif space is not None:
                space.lens = mm
            elif scene.camera is not None:
                scene.camera.data.lens = mm

        elif control_id == "timeline_scrub" and isinstance(value, (int, float)):
            delta = int(round(float(value)))
            span = max(1, int(scene.frame_end) - int(scene.frame_start) + 1)
            next_f = int(scene.frame_start) + (
                (int(scene.frame_current) - int(scene.frame_start) + delta) % span
            )
            scene.frame_set(next_f)

        elif control_id == "play_toggle" and event == "tap":
            if win is not None and scr is not None and area is not None and reg is not None:
                with bpy.context.temp_override(
                    window=win, screen=scr, area=area, region=reg
                ):
                    bpy.ops.screen.animation_play()

        elif control_id == "clean_viewport" and event == "tap":
            cur_clean = bool(getattr(scr, "show_fullscreen", False)) if scr else False
            self._set_clean_viewport(not cur_clean, record_ownership=not cur_clean)

        elif control_id == "wire_overlay" and event == "tap":
            if space is not None:
                cur_wire = bool(
                    space.overlay.show_overlays and space.overlay.show_wireframes
                )
                if not cur_wire:
                    space.overlay.show_overlays = True
                    space.overlay.show_wireframes = True
                    space.overlay.wireframe_opacity = 0.65
                else:
                    space.overlay.show_wireframes = False

        elif control_id == "sculpt_brush" and isinstance(value, str):
            self._activate_sculpt_brush(scene, value, win, scr, area, reg)

        elif control_id == "sculpt_size" and isinstance(value, (int, float)):
            _sc, ups = self._sculpt_paint_settings(scene)
            if ups is not None:
                if hasattr(ups, "use_unified_size"):
                    ups.use_unified_size = True
                ups.size = int(round(max(10.0, min(220.0, float(value)))))

        elif control_id == "sculpt_strength" and isinstance(value, (int, float)):
            _sc, ups = self._sculpt_paint_settings(scene)
            if ups is not None:
                if hasattr(ups, "use_unified_strength"):
                    ups.use_unified_strength = True
                ups.strength = max(0.05, min(1.0, float(value) / 100.0))

        elif control_id == "sculpt_sym_x" and event == "tap":
            sc, _ups = self._sculpt_paint_settings(scene)
            if sc is not None and hasattr(sc, "use_symmetry_x"):
                sc.use_symmetry_x = not bool(sc.use_symmetry_x)

        elif control_id == "sculpt_subdiv" and event == "tap":
            added = self._subdivide_active_sculpt_mesh(scene)
            if added > 0:
                notice_zh = f"已细化雕刻网格（当前 {added} 顶点）"
                notice_en = f"Subdivided sculpt mesh ({added} verts)"

        elif control_id == "render_hq" and event == "tap":
            rendered_path = self._render_hq_still(epoch, scene)
            if rendered_path:
                fname = Path(rendered_path).name
                notice_zh = f"已导出高清渲染 {fname}"
                notice_en = f"Rendered HQ still {fname}"

        next_surface = self.build_surface() if surface_changed else None
        state = self.collect_state()
        if surface_changed:
            self._last_pushed_state = dict(state)
            patch = state
        else:
            patch = {
                k: v
                for k, v in state.items()
                if self._last_pushed_state.get(k) != v
            }
            self._last_pushed_state.update(patch)
        result: dict = {"state": patch}
        if next_surface is not None:
            result["surface"] = next_surface
        if notice_zh:
            result["notice"] = notice_zh
        if notice_en:
            result["noticeEn"] = notice_en
        if rendered_path:
            result["renderedImagePath"] = rendered_path
        return result

    # ── Gyro Crane Director Virtual Camera & Live Keyframe Recorder ──

    def _resolve_camera_focus_pivot(self, scene, cam) -> tuple[float, float, float]:
        if cam is not None and getattr(cam, "data", None) is not None:
            dof = getattr(cam.data, "dof", None)
            fobj = getattr(dof, "focus_object", None) if dof is not None else None
            if fobj is not None:
                loc = fobj.matrix_world.translation
                return (float(loc.x), float(loc.y), float(loc.z))
            for con in cam.constraints:
                if con.type in ("TRACK_TO", "DAMPED_TRACK") and getattr(con, "target", None) is not None:
                    loc = con.target.matrix_world.translation
                    return (float(loc.x), float(loc.y), float(loc.z))
        core = scene.objects.get("Orbis_Crystal_Core")
        if core is not None:
            loc = core.matrix_world.translation
            return (float(loc.x), float(loc.y), float(loc.z))
        active = self._active_object(scene)
        if active is not None and active != cam:
            loc = active.matrix_world.translation
            return (float(loc.x), float(loc.y), float(loc.z))
        return (0.0, 0.0, 0.0)

    def _ensure_director_camera(self, scene, space):
        cam = scene.camera
        if cam is None:
            cams = self._list_scene_cameras(scene)
            if cams:
                cam = cams[0]
                scene.camera = cam
        if cam is None:
            cdata = bpy.data.cameras.new("Orbis_Director_Cam_Data")
            cdata.lens = 50.0
            cdata.dof.use_dof = True
            cdata.dof.aperture_fstop = 2.2
            cam = bpy.data.objects.new("Orbis_Director_Cam", cdata)
            scene.collection.objects.link(cam)
            piv = self._resolve_camera_focus_pivot(scene, None)
            cam.location = (piv[0], piv[1] - 5.2, piv[2] + 1.4)
            look = Vector(piv) - cam.location
            if look.length > 0.001:
                cam.rotation_euler = look.to_track_quat("-Z", "Y").to_euler()
            scene.camera = cam
        if space is not None:
            r3d = getattr(space, "region_3d", None)
            if r3d is not None:
                r3d.view_perspective = "CAMERA"
        return cam

    def _begin_imu_camera(self, scene, space) -> None:
        cam = self._ensure_director_camera(scene, space)
        if cam is None:
            return
        piv = self._resolve_camera_focus_pivot(scene, cam)
        rel = cam.location - Vector(piv)
        radius = max(0.75, float(rel.length))
        az0 = math.atan2(float(rel.y), float(rel.x))
        el0 = math.asin(max(-0.98, min(0.98, float(rel.z) / radius)))
        self._imu_anchor = (cam.name, piv, radius, az0, el0)
        self._imu_active = True

    def _update_imu_camera(self, scene, space, pitch_deg: float, yaw_deg: float, roll_deg: float) -> None:
        if self._imu_anchor is None:
            self._begin_imu_camera(scene, space)
        if self._imu_anchor is None:
            return
        cam_name, piv, radius, az0, el0 = self._imu_anchor
        cam = scene.objects.get(cam_name) or self._ensure_director_camera(scene, space)
        if cam is None:
            return
        az = az0 + math.radians(yaw_deg * 1.55)
        el = max(-0.55, min(1.32, el0 + math.radians(pitch_deg * 1.25)))
        ce = math.cos(el)
        nx = piv[0] + radius * ce * math.cos(az)
        ny = piv[1] + radius * ce * math.sin(az)
        nz = piv[2] + radius * math.sin(el)
        cam.location = (nx, ny, nz)

        has_track_constraint = any(
            c.type in ("TRACK_TO", "DAMPED_TRACK") and not c.mute and getattr(c, "target", None) is not None
            for c in cam.constraints
        )
        if not has_track_constraint:
            look_vec = Vector(piv) - cam.location
            if look_vec.length > 0.001:
                q = look_vec.to_track_quat("-Z", "Y")
                if abs(roll_deg) > 0.05:
                    q = q @ Quaternion(Vector((0.0, 0.0, -1.0)), math.radians(roll_deg * 0.45))
                cam.rotation_euler = q.to_euler()

        if self._record_cam_keyframes:
            f = int(scene.frame_current)
            try:
                cam.keyframe_insert(data_path="location", frame=f)
                if not has_track_constraint:
                    cam.keyframe_insert(data_path="rotation_euler", frame=f)
            except Exception:
                pass

    # ── Touch Sculpt Mode & Brush Management ──

    def _select_sculpt_target_mesh(self, scene):
        if bool(scene.get(self.SHOWCASE_TAG_KEY)):
            core = scene.objects.get("Orbis_Crystal_Core")
            if core is not None and core.type == "MESH":
                return core
        cur = self._active_object(scene)
        if cur is not None and cur.type == "MESH":
            return cur
        meshes = [
            o for o in scene.objects
            if o.type == "MESH" and o.name != "Orbis_Studio_Floor"
        ]
        return meshes[0] if meshes else None

    def _subdivide_active_sculpt_mesh(self, scene) -> int:
        import bmesh

        target = self._select_sculpt_target_mesh(scene)
        if target is None or target.type != "MESH":
            return 0
        was_sculpt = getattr(target, "mode", "OBJECT") == "SCULPT"
        if was_sculpt:
            self._set_mode_on_object(scene, target, "OBJECT")
        mesh = target.data
        if len(mesh.vertices) < 40000:
            bm = bmesh.new()
            bm.from_mesh(mesh)
            bmesh.ops.subdivide_edges(
                bm,
                edges=list(bm.edges),
                cuts=1,
                use_grid_fill=True,
                smooth=0.85,
            )
            for face in bm.faces:
                face.smooth = True
            bm.to_mesh(mesh)
            bm.free()
            mesh.update()
        if was_sculpt:
            self._set_mode_on_object(scene, target, "SCULPT")
        return len(mesh.vertices)

    def _set_mode_on_object(self, scene, target, mode: str) -> bool:
        vl = self._active_view_layer(scene)
        if vl is not None:
            for o in scene.objects:
                try:
                    o.select_set(False, view_layer=vl)
                except Exception:
                    pass
            try:
                target.select_set(True, view_layer=vl)
            except Exception:
                pass
            vl.objects.active = target
        win, scr, area, reg, space = _find_primary_view3d()
        try:
            if win is not None and scr is not None and area is not None and reg is not None:
                with bpy.context.temp_override(
                    window=win,
                    screen=scr,
                    area=area,
                    region=reg,
                    scene=scene,
                    view_layer=vl,
                    active_object=target,
                    object=target,
                ):
                    bpy.ops.object.mode_set(mode=mode)
            else:
                with bpy.context.temp_override(
                    scene=scene,
                    view_layer=vl,
                    active_object=target,
                    object=target,
                ):
                    bpy.ops.object.mode_set(mode=mode)
            if mode == "SCULPT" and space is not None:
                r3d = getattr(space, "region_3d", None)
                if r3d is not None and getattr(r3d, "view_perspective", "") == "CAMERA":
                    r3d.view_perspective = "PERSP"
            return True
        except Exception:
            return False

    def _switch_object_mode(self, scene, target_mode: str) -> bool:
        target = self._select_sculpt_target_mesh(scene)
        if target is None:
            return False
        if target_mode == "SCULPT":
            if bool(scene.get(self.SHOWCASE_TAG_KEY)) and len(target.data.vertices) < 1200:
                # Auto-subdivide showcase crystal core into a responsive 2,500+ vert sculpt clay surface
                self._subdivide_active_sculpt_mesh(scene)
                self._subdivide_active_sculpt_mesh(scene)
            ok = self._set_mode_on_object(scene, target, "SCULPT")
            sc, _ups = self._sculpt_paint_settings(scene)
            if sc is not None and hasattr(sc, "use_symmetry_x"):
                sc.use_symmetry_x = True
            return ok
        return self._set_mode_on_object(scene, target, "OBJECT")

    def _activate_sculpt_brush(self, scene, brush_name: str, win, scr, area, reg) -> None:
        if brush_name not in ("Draw", "Clay Strips", "Grab", "Smooth"):
            return
        self._sculpt_brush_name = brush_name
        rel_id = f"brushes/essentials_brushes-mesh_sculpt.blend/Brush/{brush_name}"
        try:
            if win is not None and scr is not None and area is not None and reg is not None:
                with bpy.context.temp_override(window=win, screen=scr, area=area, region=reg):
                    bpy.ops.brush.asset_activate(
                        asset_library_type="ESSENTIALS",
                        asset_library_identifier="",
                        relative_asset_identifier=rel_id,
                    )
            else:
                vl = self._active_view_layer(scene)
                with bpy.context.temp_override(scene=scene, view_layer=vl):
                    bpy.ops.brush.asset_activate(
                        asset_library_type="ESSENTIALS",
                        asset_library_identifier="",
                        relative_asset_identifier=rel_id,
                    )
            return
        except Exception:
            pass
        sc, _ups = self._sculpt_paint_settings(scene)
        b = bpy.data.brushes.get(brush_name)
        if sc is not None and b is not None:
            try:
                sc.brush = b
            except Exception:
                pass

    # ──Showcase Parametric Geometry Growth & Studio Lighting ──

    def _apply_showcase_morph(self, scene, pct: float) -> None:
        t = max(0.0, min(1.0, pct / 100.0))
        scene["_orbis_geo_morph"] = pct

        core = scene.objects.get("Orbis_Crystal_Core")
        if core is not None:
            bevel = core.modifiers.get("JewelBevel")
            if bevel is not None:
                bevel.width = 0.008 + 0.036 * t
            twist = core.modifiers.get("OrbisTwist")
            if twist is not None:
                twist.angle = math.radians(t * 115.0)
            s = 1.0 + 0.20 * t
            core.scale = (s, s, 1.0 + 0.34 * t)

        mid = scene.objects.get("Orbis_Mid_Titanium_Gimbal")
        if mid is not None:
            bend = mid.modifiers.get("OrbisWave")
            if bend is not None:
                bend.angle = math.radians(t * 74.0)
            mid.scale = (1.0 + 0.16 * t, 1.0 + 0.16 * t, 1.0 + 0.42 * t)

        outer = scene.objects.get("Orbis_Outer_Halo")
        if outer is not None:
            outer_tw = outer.modifiers.get("OrbisHaloTwist")
            if outer_tw is not None:
                outer_tw.angle = math.radians(-t * 90.0)
            outer.scale = (1.0 + 0.26 * t, 1.0 + 0.26 * t, 1.0 + 0.18 * t)

        sat_piv = scene.objects.get("Orbis_Satellite_Orbit")
        if sat_piv is not None:
            bs = 0.86 + 0.44 * t
            sat_piv.scale = (bs, bs, bs)

    def _apply_light_orbit(self, scene, deg: float) -> None:
        rad = math.radians(deg)
        rig = scene.objects.get("OrbisLightRig")
        if rig is not None:
            rig.rotation_euler.z = rad
            return
        lights = [o for o in scene.objects if o.type == "LIGHT"]
        if lights:
            key_light = max(lights, key=lambda l: float(getattr(l.data, "energy", 0.0)))
            dist = math.hypot(float(key_light.location.x), float(key_light.location.y))
            if dist < 0.2:
                key_light.rotation_euler.z = rad
            else:
                key_light.location.x = dist * math.cos(rad)
                key_light.location.y = dist * math.sin(rad)

    def _apply_light_power(self, scene, pct: float) -> None:
        factor = pct / 100.0
        for obj in scene.objects:
            if obj.type == "LIGHT" and obj.data is not None:
                key = f"{scene.name}:{obj.name}"
                if key not in self._base_light_energies:
                    self._base_light_energies[key] = max(1.0, float(obj.data.energy))
                obj.data.energy = self._base_light_energies[key] * factor
        amber_mat = bpy.data.materials.get("Orbis_AmberGlow")
        if amber_mat is not None and amber_mat.node_tree is not None:
            bsdf = amber_mat.node_tree.nodes.get("Principled BSDF")
            if bsdf is not None:
                _set_bsdf_input(bsdf, ("Emission Strength",), 9.0 * factor)

    def _render_hq_still(self, epoch: int, scene) -> str | None:
        if self._rendering:
            return None
        win, scr, _area, _reg, space = _find_primary_view3d()
        was_playing = bool(getattr(scr, "is_animation_playing", False)) if scr else False
        if was_playing and win is not None and scr is not None:
            try:
                area = next((a for a in scr.areas if a.type == "VIEW_3D"), scr.areas[0])
                reg = next((r for r in area.regions if r.type == "WINDOW"), area.regions[0])
                with bpy.context.temp_override(window=win, screen=scr, area=area, region=reg):
                    bpy.ops.screen.animation_play()
            except Exception:
                pass

        self._rendering = True
        self._render_progress = 0.25
        self._emit_to_active(
            epoch,
            {"method": "state.patch", "patch": self.collect_state()},
        )
        out_dir = _orbis_home_dir() / "renders"
        out_dir.mkdir(parents=True, exist_ok=True)
        out_file = out_dir / f"orbis-blender-{int(time.time())}.png"

        prev_filepath = scene.render.filepath
        prev_format = scene.render.image_settings.file_format
        try:
            if scene.camera is None:
                cams = self._list_scene_cameras(scene)
                if cams:
                    scene.camera = cams[0]
            scene.render.filepath = str(out_file)
            scene.render.image_settings.file_format = "PNG"
            if scene.camera is not None:
                bpy.ops.render.render(write_still=True, scene=scene.name)
            elif win is not None and scr is not None and space is not None:
                area = next((a for a in scr.areas if a.type == "VIEW_3D"), None)
                reg = (
                    next((r for r in area.regions if r.type == "WINDOW"), None)
                    if area
                    else None
                )
                if area is not None and reg is not None:
                    with bpy.context.temp_override(
                        window=win, screen=scr, area=area, region=reg
                    ):
                        bpy.ops.render.opengl(write_still=True)
            self._render_progress = 1.0
            return str(out_file) if out_file.exists() else None
        finally:
            scene.render.filepath = prev_filepath
            scene.render.image_settings.file_format = prev_format
            self._rendering = False
            self._render_progress = 0.0
            if was_playing and win is not None and scr is not None:
                try:
                    area = next((a for a in scr.areas if a.type == "VIEW_3D"), scr.areas[0])
                    reg = next((r for r in area.regions if r.type == "WINDOW"), area.regions[0])
                    with bpy.context.temp_override(window=win, screen=scr, area=area, region=reg):
                        bpy.ops.screen.animation_play()
                except Exception:
                    pass

    # ── Procedural "Kinetic Iridescent Studio Showcase" (< 300 ms, 0 External Assets) ──

    def _is_untouched_factory_scene(self, scene) -> bool:
        if getattr(bpy.data, "filepath", ""):
            return False
        if getattr(bpy.data, "is_dirty", False) and not scene.get(self.SHOWCASE_TAG_KEY):
            return False
        meshes = [o for o in scene.objects if o.type == "MESH"]
        if len(meshes) == 1 and meshes[0].name == "Cube" and len(meshes[0].data.vertices) == 8:
            return True
        if len(meshes) == 0 and len(scene.objects) <= 3:
            return True
        return False

    def build_or_reset_showcase(self) -> None:
        win, scr, area, reg, space = _find_primary_view3d()
        cur_scene = self._active_scene()

        if bool(cur_scene.get(self.SHOWCASE_TAG_KEY)):
            target_scene = cur_scene
        elif self._is_untouched_factory_scene(cur_scene):
            target_scene = cur_scene
        else:
            if self._user_origin_scene_name is None:
                self._user_origin_scene_name = cur_scene.name
            existing_owned = next(
                (sc for sc in bpy.data.scenes if bool(sc.get(self.SHOWCASE_TAG_KEY))),
                None,
            )
            if existing_owned is not None:
                target_scene = existing_owned
            else:
                desired_name = self.SHOWCASE_SCENE_NAME
                if desired_name in bpy.data.scenes:
                    desired_name = "Orbis Studio Showcase"
                target_scene = bpy.data.scenes.new(desired_name)
                target_scene[self.SHOWCASE_TAG_KEY] = True
            if win is not None:
                win.scene = target_scene
            else:
                self._headless_active_scene_name = target_scene.name

        scene_cols = [target_scene.collection, *target_scene.collection.children_recursive]
        for obj in list(target_scene.objects):
            for col in scene_cols:
                if obj.name in col.objects:
                    col.objects.unlink(obj)
            if obj.users == 0:
                bpy.data.objects.remove(obj)

        target_scene[self.SHOWCASE_TAG_KEY] = True
        target_scene.frame_start = 1
        target_scene.frame_end = 240
        target_scene.frame_set(1)
        target_scene.render.fps = 60
        target_scene.render.resolution_x = 1920
        target_scene.render.resolution_y = 1080
        target_scene.render.engine = _preferred_eevee_engine()

        eevee = getattr(target_scene, "eevee", None)
        if eevee is not None:
            for attr, val in (
                ("use_raytracing", True),
                ("taa_samples", 32),
                ("taa_render_samples", 64),
                ("use_shadows", True),
            ):
                if hasattr(eevee, attr):
                    try:
                        setattr(eevee, attr, val)
                    except Exception:
                        pass

        try:
            vs = target_scene.view_settings
            looks = [
                it.identifier
                for it in vs.bl_rna.properties["look"].enum_items
            ]
            for candidate in ("AgX - High Contrast", "Medium High Contrast"):
                if candidate in looks:
                    vs.look = candidate
                    break
            vs.exposure = 0.25
        except Exception:
            pass

        world = bpy.data.worlds.get("Orbis_Studio_World") or bpy.data.worlds.new(
            "Orbis_Studio_World"
        )
        if world.node_tree is None:
            world.use_nodes = True
        bg = world.node_tree.nodes.get("Background")
        if bg is not None:
            bg.inputs[0].default_value = (0.010, 0.014, 0.026, 1.0)
            bg.inputs[1].default_value = 0.65
        target_scene.world = world

        def make_mat(name: str):
            m = bpy.data.materials.get(name) or bpy.data.materials.new(name)
            if m.node_tree is None:
                m.use_nodes = True
            return m, m.node_tree.nodes.get("Principled BSDF")

        mat_titanium, bsdf_ti = make_mat("Orbis_IridescentTitanium")
        if bsdf_ti:
            _set_bsdf_input(bsdf_ti, ("Base Color",), (0.64, 0.68, 0.78, 1.0))
            _set_bsdf_input(bsdf_ti, ("Metallic",), 1.0)
            _set_bsdf_input(bsdf_ti, ("Roughness",), 0.13)
            _set_bsdf_input(bsdf_ti, ("Anisotropic",), 0.75)
            _set_bsdf_input(bsdf_ti, ("Coat Weight", "Clearcoat"), 0.75)
            _set_bsdf_input(bsdf_ti, ("Coat Roughness",), 0.05)
            _set_bsdf_input(bsdf_ti, ("Thin Film Thickness",), 560.0)
            _set_bsdf_input(bsdf_ti, ("Thin Film IOR",), 1.38)

        mat_obsidian, bsdf_ob = make_mat("Orbis_GunmetalHalo")
        if bsdf_ob:
            _set_bsdf_input(bsdf_ob, ("Base Color",), (0.18, 0.21, 0.28, 1.0))
            _set_bsdf_input(bsdf_ob, ("Metallic",), 1.0)
            _set_bsdf_input(bsdf_ob, ("Roughness",), 0.16)
            _set_bsdf_input(bsdf_ob, ("Thin Film Thickness",), 475.0)
            _set_bsdf_input(bsdf_ob, ("Thin Film IOR",), 1.42)

        mat_crystal, bsdf_cr = make_mat("Orbis_CrystalCore")
        if hasattr(mat_crystal, "use_raytrace_refraction"):
            mat_crystal.use_raytrace_refraction = True
        if bsdf_cr:
            _set_bsdf_input(bsdf_cr, ("Base Color",), (0.16, 0.48, 0.88, 1.0))
            _set_bsdf_input(bsdf_cr, ("Metallic",), 0.38)
            _set_bsdf_input(bsdf_cr, ("Roughness",), 0.05)
            _set_bsdf_input(bsdf_cr, ("IOR",), 1.62)
            _set_bsdf_input(bsdf_cr, ("Transmission Weight", "Transmission"), 0.72)
            _set_bsdf_input(bsdf_cr, ("Coat Weight", "Clearcoat"), 1.0)
            _set_bsdf_input(bsdf_cr, ("Coat Roughness",), 0.02)
            _set_bsdf_input(bsdf_cr, ("Thin Film Thickness",), 510.0)
            _set_bsdf_input(bsdf_cr, ("Thin Film IOR",), 1.36)

        mat_amber, bsdf_am = make_mat("Orbis_AmberGlow")
        if bsdf_am:
            _set_bsdf_input(bsdf_am, ("Base Color",), (1.0, 0.72, 0.28, 1.0))
            _set_bsdf_input(bsdf_am, ("Metallic",), 0.85)
            _set_bsdf_input(bsdf_am, ("Roughness",), 0.12)
            _set_bsdf_input(bsdf_am, ("Emission Color", "Emission"), (1.0, 0.56, 0.16, 1.0))
            _set_bsdf_input(bsdf_am, ("Emission Strength",), 9.0)

        mat_stage, bsdf_st = make_mat("Orbis_DarkPorcelainFloor")
        if bsdf_st:
            _set_bsdf_input(bsdf_st, ("Base Color",), (0.028, 0.032, 0.044, 1.0))
            _set_bsdf_input(bsdf_st, ("Metallic",), 0.25)
            _set_bsdf_input(bsdf_st, ("Roughness",), 0.16)
            _set_bsdf_input(bsdf_st, ("Coat Weight", "Clearcoat"), 0.55)
            _set_bsdf_input(bsdf_st, ("Coat Roughness",), 0.12)

        def link_new_obj(name: str, data):
            obj = bpy.data.objects.new(name, data)
            target_scene.collection.objects.link(obj)
            return obj

        def add_driver_expr(obj, prop: str, index: int, expr: str) -> None:
            try:
                fcurve = obj.driver_add(prop, index)
                fcurve.driver.type = "SCRIPTED"
                fcurve.driver.expression = expr
            except Exception:
                pass

        import bmesh

        def make_smooth_mesh(name: str, build_fn, mat, subsurf_levels: int = 1):
            mesh = bpy.data.meshes.new(name + "_Mesh")
            bm = bmesh.new()
            build_fn(bm)
            for face in bm.faces:
                face.smooth = True
            bm.to_mesh(mesh)
            bm.free()
            mesh.materials.append(mat)
            obj = link_new_obj(name, mesh)
            if subsurf_levels > 0:
                mod = obj.modifiers.new("Subsurf", "SUBSURF")
                mod.levels = subsurf_levels
                mod.render_levels = subsurf_levels + 1
            return obj

        def build_torus_bm(bm, major_r: float, minor_r: float, seg_u: int, seg_v: int, z_flatten: float = 1.0):
            verts_grid = []
            for i in range(seg_u):
                u = math.tau * i / seg_u
                cu, su = math.cos(u), math.sin(u)
                ring = []
                for j in range(seg_v):
                    v = math.tau * j / seg_v
                    cv, sv = math.cos(v), math.sin(v)
                    r = major_r + minor_r * cv
                    x = r * cu
                    y = r * su
                    z = minor_r * sv * z_flatten
                    ring.append(bm.verts.new((x, y, z)))
                verts_grid.append(ring)
            for i in range(seg_u):
                ni = (i + 1) % seg_u
                for j in range(seg_v):
                    nj = (j + 1) % seg_v
                    bm.faces.new(
                        (
                            verts_grid[i][j],
                            verts_grid[ni][j],
                            verts_grid[ni][nj],
                            verts_grid[i][nj],
                        )
                    )

        center_z = 1.24

        # 1. Refractive Faceted Crystal Core + Parametric Twist & Bevel Modifiers
        core = make_smooth_mesh(
            "Orbis_Crystal_Core",
            lambda bm: bmesh.ops.create_icosphere(bm, subdivisions=2, radius=0.40),
            mat_crystal,
            subsurf_levels=0,
        )
        for poly in core.data.polygons:
            poly.use_smooth = False
        bevel = core.modifiers.new("JewelBevel", "BEVEL")
        bevel.width = 0.016
        bevel.segments = 3
        twist = core.modifiers.new("OrbisTwist", "SIMPLE_DEFORM")
        twist.deform_method = "TWIST"
        twist.deform_axis = "Z"
        twist.angle = math.radians(28.0)
        core.location = (0.0, 0.0, center_z)
        add_driver_expr(core, "location", 2, f"{center_z} + 0.045 * sin(frame * 0.05235987756)")
        add_driver_expr(core, "rotation_euler", 2, "frame * 0.02617993878")
        add_driver_expr(core, "rotation_euler", 0, "0.35 * sin(frame * 0.02617993878)")

        core_light_data = bpy.data.lights.new("OrbisCoreSparkData", type="POINT")
        core_light_data.color = (0.20, 0.65, 1.0)
        core_light_data.energy = 12.0
        core_light_data.shadow_soft_size = 0.18
        core_light = link_new_obj("Orbis_Core_Spark", core_light_data)
        core_light.parent = core

        # 2. Inner Luminous Amber Ring
        inner_ring = make_smooth_mesh(
            "Orbis_Inner_Amber_Ring",
            lambda bm: build_torus_bm(bm, 0.62, 0.030, 80, 24, z_flatten=1.35),
            mat_amber,
            subsurf_levels=1,
        )
        inner_ring.location = (0.0, 0.0, center_z)
        add_driver_expr(inner_ring, "rotation_euler", 0, "0.55 + frame * 0.05235987756")
        add_driver_expr(inner_ring, "rotation_euler", 1, "-frame * 0.02617993878")

        # 3. Middle Iridescent Titanium Gimbal + Parametric Wave Deform
        mid_ring = make_smooth_mesh(
            "Orbis_Mid_Titanium_Gimbal",
            lambda bm: build_torus_bm(bm, 0.94, 0.068, 96, 28, z_flatten=1.95),
            mat_titanium,
            subsurf_levels=1,
        )
        mid_wave = mid_ring.modifiers.new("OrbisWave", "SIMPLE_DEFORM")
        mid_wave.deform_method = "BEND"
        mid_wave.deform_axis = "X"
        mid_wave.angle = math.radians(18.0)
        mid_ring.location = (0.0, 0.0, center_z)
        add_driver_expr(mid_ring, "rotation_euler", 0, "0.92 * cos(frame * 0.02617993878)")
        add_driver_expr(mid_ring, "rotation_euler", 1, "0.92 * sin(frame * 0.02617993878)")
        add_driver_expr(mid_ring, "rotation_euler", 2, "frame * 0.02617993878")

        # 4. Outer Sculpted Gunmetal Halo + Orbiting Satellites
        outer_ring = make_smooth_mesh(
            "Orbis_Outer_Halo",
            lambda bm: build_torus_bm(bm, 1.30, 0.054, 112, 28, z_flatten=1.75),
            mat_obsidian,
            subsurf_levels=1,
        )
        halo_tw = outer_ring.modifiers.new("OrbisHaloTwist", "SIMPLE_DEFORM")
        halo_tw.deform_method = "TWIST"
        halo_tw.deform_axis = "Y"
        halo_tw.angle = math.radians(-22.0)
        outer_ring.location = (0.0, 0.0, center_z)
        outer_ring.rotation_euler = (0.42, -0.28, 0.0)
        add_driver_expr(outer_ring, "rotation_euler", 2, "-frame * 0.02617993878")
        add_driver_expr(outer_ring, "rotation_euler", 1, "-0.28 + 0.18 * sin(frame * 0.02617993878)")

        sat_pivot = link_new_obj("Orbis_Satellite_Orbit", None)
        sat_pivot.location = (0.0, 0.0, center_z)
        sat_pivot.rotation_euler = (-0.24, 0.32, 0.0)
        add_driver_expr(sat_pivot, "rotation_euler", 2, "frame * 0.02617993878")

        sat_mesh = bpy.data.meshes.new("Orbis_Sat_Mesh")
        bm_sat = bmesh.new()
        bmesh.ops.create_uvsphere(bm_sat, u_segments=24, v_segments=16, radius=0.052)
        for f in bm_sat.faces:
            f.smooth = True
        bm_sat.to_mesh(sat_mesh)
        bm_sat.free()
        sat_mesh.materials.append(mat_titanium)
        for idx in range(12):
            ang = math.tau * idx / 12.0
            sat = link_new_obj(f"Orbis_Sat_{idx:02d}", sat_mesh)
            sat.parent = sat_pivot
            sat.location = (1.56 * math.cos(ang), 1.56 * math.sin(ang), 0.0)

        # 5. Recessed Dark Porcelain & Gold Trim Pedestal + Infinity Floor
        floor = make_smooth_mesh(
            "Orbis_Studio_Floor",
            lambda bm: bmesh.ops.create_circle(
                bm, cap_ends=True, cap_tris=False, segments=96, radius=14.0
            ),
            mat_stage,
            subsurf_levels=0,
        )
        floor.location = (0.0, 0.0, 0.0)

        pedestal_ring = make_smooth_mesh(
            "Orbis_Pedestal_Rim",
            lambda bm: build_torus_bm(bm, 1.35, 0.028, 96, 20, z_flatten=0.55),
            mat_titanium,
            subsurf_levels=1,
        )
        pedestal_ring.location = (0.0, 0.0, 0.016)

        pedestal_glow = make_smooth_mesh(
            "Orbis_Pedestal_Glow",
            lambda bm: build_torus_bm(bm, 0.88, 0.014, 80, 16, z_flatten=0.5),
            mat_amber,
            subsurf_levels=0,
        )
        pedestal_glow.location = (0.0, 0.0, 0.012)

        # 6. 3-Point Rigged Cinema Studio Lights
        self._base_light_energies.clear()
        self._light_angle_deg = 35.0
        self._light_power_pct = 100.0
        self._geo_morph_pct = 25.0
        self._apply_showcase_morph(target_scene, self._geo_morph_pct)

        light_rig = link_new_obj("OrbisLightRig", None)
        light_rig.location = (0.0, 0.0, center_z)
        light_rig.rotation_euler = (0.0, 0.0, math.radians(self._light_angle_deg))

        def add_area_light(
            name: str,
            loc: tuple[float, float, float],
            energy: float,
            color: tuple[float, float, float],
            size: float,
        ):
            ldata = bpy.data.lights.new(name + "_Data", type="AREA")
            ldata.energy = energy
            ldata.color = color
            ldata.size = size
            lobj = link_new_obj(name, ldata)
            lobj.parent = light_rig
            lobj.location = loc
            c = lobj.constraints.new(type="TRACK_TO")
            c.target = core
            c.track_axis = "TRACK_NEGATIVE_Z"
            c.up_axis = "UP_Y"
            self._base_light_energies[f"{target_scene.name}:{name}"] = energy
            return lobj

        add_area_light("Orbis_Key_Warm", (3.1, -2.1, 1.65), 620.0, (1.0, 0.72, 0.36), 2.1)
        add_area_light("Orbis_Rim_Cyan", (-3.1, 2.1, 0.95), 540.0, (0.18, 0.68, 1.0), 2.3)
        add_area_light("Orbis_Accent_Violet", (-1.8, -2.7, -0.35), 240.0, (0.72, 0.34, 1.0), 1.8)
        add_area_light("Orbis_Top_Softbox", (0.0, 0.4, 3.05), 260.0, (0.90, 0.93, 1.0), 2.8)
        self._base_light_energies[f"{target_scene.name}:Orbis_Core_Spark"] = 12.0

        # 7. 3 Cinema DOF Cameras
        def add_studio_cam(
            name: str,
            zh: str,
            en: str,
            loc: tuple[float, float, float],
            lens: float,
            fstop: float,
            target_obj,
        ):
            cdata = bpy.data.cameras.new(name + "_Data")
            cdata.lens = lens
            cdata.dof.use_dof = True
            cdata.dof.focus_object = target_obj
            cdata.dof.aperture_fstop = fstop
            cobj = link_new_obj(name, cdata)
            cobj.location = loc
            cobj["_orbis_label_zh"] = zh
            cobj["_orbis_label_en"] = en
            tr = cobj.constraints.new(type="TRACK_TO")
            tr.target = target_obj
            tr.track_axis = "TRACK_NEGATIVE_Z"
            tr.up_axis = "UP_Y"
            return cobj

        cam_hero = add_studio_cam(
            "Cam_1_Hero", "特写", "Hero", (0.0, -5.85, 1.56), 68.0, 2.0, core
        )
        add_studio_cam(
            "Cam_2_Wide", "广角", "Wide", (2.25, -3.15, 0.64), 34.0, 3.6, core
        )
        add_studio_cam(
            "Cam_3_Macro", "微距", "Macro", (-1.55, -2.85, 1.52), 115.0, 1.4, core
        )
        target_scene.camera = cam_hero

        vl = self._active_view_layer(target_scene)
        if vl is not None:
            vl.objects.active = core

        win, scr, area, reg, space = _find_primary_view3d()
        if space is not None:
            try:
                space.shading.type = "RENDERED"
            except Exception:
                pass
            try:
                space.overlay.show_overlays = False
            except Exception:
                pass
            r3d = getattr(space, "region_3d", None)
            if r3d is not None:
                r3d.view_perspective = "CAMERA"
        if (
            win is not None
            and scr is not None
            and area is not None
            and reg is not None
            and not getattr(scr, "is_animation_playing", False)
        ):
            try:
                with bpy.context.temp_override(
                    window=win, screen=scr, area=area, region=reg
                ):
                    bpy.ops.screen.animation_play()
            except Exception:
                pass


_ORBIS_BRIDGE_SINGLETON: OrbisBlenderStageBridge | None = None


def _boot_orbis_stage_bridge() -> None:
    global _ORBIS_BRIDGE_SINGLETON
    if _ORBIS_BRIDGE_SINGLETON is not None or bpy is None:
        return
    if os.environ.get("ORBIS_DISABLE_BLENDER_STAGE_BRIDGE") == "1":
        return
    if getattr(bpy.app, "background", False) and os.environ.get(
        "ORBIS_TEST_BLENDER_STAGE_BRIDGE"
    ) != "1":
        return
    _ORBIS_BRIDGE_SINGLETON = OrbisBlenderStageBridge()
    _ORBIS_BRIDGE_SINGLETON.start()


_boot_orbis_stage_bridge()
`;
