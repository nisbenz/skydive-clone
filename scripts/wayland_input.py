#!/usr/bin/env python3
"""
Skyline Persistent Native Wayland Input Daemon (<2ms per event).
Speaks raw Wayland wire protocol directly to Hyprland/wlroots over $WAYLAND_DISPLAY:
  - zwlr_virtual_pointer_manager_v1 (absolute move, click, double-click, right-click, drag, scroll)
  - zwp_virtual_keyboard_manager_v1 (hardware key events + modifiers)
  - wl-copy + Ctrl+V / Ctrl+Shift+V for 100% layout-independent Unicode text typing

Zero external Python packages, zero sudo, zero wlrctl/wtype/xdotool required!
Reads newline-delimited JSON commands on stdin, writes JSON responses on stdout.
"""

import array
import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
import time

BTN_LEFT = 0x110
BTN_RIGHT = 0x111
BTN_MIDDLE = 0x112

# Standard Linux evdev keycodes (matching XKB keycode - 8)
EVDEV_KEYS = {
    "escape": 1, "esc": 1,
    "1": 2, "2": 3, "3": 4, "4": 5, "5": 6, "6": 7, "7": 8, "8": 9, "9": 10, "0": 11,
    "minus": 12, "equal": 13, "backspace": 14, "tab": 15,
    "q": 16, "w": 17, "e": 18, "r": 19, "t": 20, "y": 21, "u": 22, "i": 23, "o": 24, "p": 25,
    "bracketleft": 26, "bracketright": 27, "return": 28, "enter": 28,
    "a": 30, "s": 31, "d": 32, "f": 33, "g": 34, "h": 35, "j": 36, "k": 37, "l": 38,
    "semicolon": 39, "apostrophe": 40, "grave": 41, "backslash": 43,
    "z": 44, "x": 45, "c": 46, "v": 47, "b": 48, "n": 49, "m": 50,
    "comma": 51, "period": 52, "slash": 53, "space": 57,
    "f1": 59, "f2": 60, "f3": 61, "f4": 62, "f5": 63, "f6": 64,
    "f7": 65, "f8": 66, "f9": 67, "f10": 68, "f11": 87, "f12": 88,
    "home": 102, "up": 103, "pageup": 104, "page_up": 104,
    "left": 105, "right": 106, "end": 107, "down": 108,
    "pagedown": 109, "page_down": 109, "insert": 110, "delete": 111,
    "super": 125, "meta": 125, "win": 125,
}

MOD_BITS = {
    "shift": 1,
    "ctrl": 4,
    "control": 4,
    "alt": 8,
    "mod1": 8,
    "super": 64,
    "meta": 64,
    "cmd": 64,
    "mod4": 64,
}

# Minimal valid US XKB keymap so zwp_virtual_keyboard_v1 can send standard evdev keys
MINIMAL_XKB_KEYMAP = """xkb_keymap {
xkb_keycodes "(unnamed)" {
    minimum = 8;
    maximum = 255;
    <ESC> = 9;
    <AE01> = 10; <AE02> = 11; <AE03> = 12; <AE04> = 13; <AE05> = 14;
    <AE06> = 15; <AE07> = 16; <AE08> = 17; <AE09> = 18; <AE10> = 19;
    <AE11> = 20; <AE12> = 21; <BKSP> = 22; <TAB> = 23;
    <AD01> = 24; <AD02> = 25; <AD03> = 26; <AD04> = 27; <AD05> = 28;
    <AD06> = 29; <AD07> = 30; <AD08> = 31; <AD09> = 32; <AD10> = 33;
    <AD11> = 34; <AD12> = 35; <RTRN> = 36; <LCTL> = 37;
    <AC01> = 38; <AC02> = 39; <AC03> = 40; <AC04> = 41; <AC05> = 42;
    <AC06> = 43; <AC07> = 44; <AC08> = 45; <AC09> = 46; <AC10> = 47;
    <AC11> = 48; <TLDE> = 49; <LFSH> = 50; <BKSL> = 51;
    <AB01> = 52; <AB02> = 53; <AB03> = 54; <AB04> = 55; <AB05> = 56;
    <AB06> = 57; <AB07> = 58; <AB08> = 59; <AB09> = 60; <AB10> = 61;
    <RTSH> = 62; <LALT> = 64; <SPCE> = 65;
    <FK01> = 67; <FK02> = 68; <FK03> = 69; <FK04> = 70; <FK05> = 71;
    <FK06> = 72; <FK07> = 73; <FK08> = 74; <FK09> = 75; <FK10> = 76;
    <FK11> = 95; <FK12> = 96;
    <HOME> = 110; <UP> = 111; <PGUP> = 112; <LEFT> = 113; <RGHT> = 114;
    <END> = 115; <DOWN> = 116; <PGDN> = 117; <INS> = 118; <DELE> = 119;
    <LWIN> = 133;
};
xkb_types "(unnamed)" {
    virtual_modifiers NumLock,Alt,LevelThree,LAlt,RAlt,RControl,LControl,ScrollLock,LevelFive,AltGr,Meta,Super,Hyper;
    type "ONE_LEVEL" { modifiers = none; level_name[Level1] = "Any"; };
    type "ALPHABETIC" {
        modifiers = Shift+Lock;
        map[Shift] = Level2;
        map[Lock] = Level2;
        level_name[Level1] = "Base";
        level_name[Level2] = "Caps";
    };
    type "TWO_LEVEL" {
        modifiers = Shift;
        map[Shift] = Level2;
        level_name[Level1] = "Base";
        level_name[Level2] = "Shift";
    };
};
xkb_compatibility "(unnamed)" {
    interpret.useModMapMods = AnyLevel;
    interpret.repeat = False;
    interpret Shift_L { action = SetMods(modifiers=Shift); };
    interpret Control_L { action = SetMods(modifiers=Control); };
    interpret Alt_L { action = SetMods(modifiers=Mod1); };
    interpret Super_L { action = SetMods(modifiers=Mod4); };
};
xkb_symbols "(unnamed)" {
    key <ESC>  { [ Escape ] };
    key <AE01> { [ 1, exclam ] };
    key <AE02> { [ 2, at ] };
    key <AE03> { [ 3, numbersign ] };
    key <AE04> { [ 4, dollar ] };
    key <AE05> { [ 5, percent ] };
    key <AE06> { [ 6, asciicircum ] };
    key <AE07> { [ 7, ampersand ] };
    key <AE08> { [ 8, asterisk ] };
    key <AE09> { [ 9, parenleft ] };
    key <AE10> { [ 0, parenright ] };
    key <AE11> { [ minus, underscore ] };
    key <AE12> { [ equal, plus ] };
    key <BKSP> { [ BackSpace ] };
    key <TAB>  { [ Tab ] };
    key <AD01> { [ q, Q ] }; key <AD02> { [ w, W ] }; key <AD03> { [ e, E ] };
    key <AD04> { [ r, R ] }; key <AD05> { [ t, T ] }; key <AD06> { [ y, Y ] };
    key <AD07> { [ u, U ] }; key <AD08> { [ i, I ] }; key <AD09> { [ o, O ] };
    key <AD10> { [ p, P ] }; key <AD11> { [ bracketleft, braceleft ] };
    key <AD12> { [ bracketright, braceright ] }; key <RTRN> { [ Return ] };
    key <LCTL> { [ Control_L ] };
    key <AC01> { [ a, A ] }; key <AC02> { [ s, S ] }; key <AC03> { [ d, D ] };
    key <AC04> { [ f, F ] }; key <AC05> { [ g, G ] }; key <AC06> { [ h, H ] };
    key <AC07> { [ j, J ] }; key <AC08> { [ k, K ] }; key <AC09> { [ l, L ] };
    key <AC10> { [ semicolon, colon ] }; key <AC11> { [ apostrophe, quotedbl ] };
    key <TLDE> { [ grave, asciitilde ] }; key <LFSH> { [ Shift_L ] };
    key <BKSL> { [ backslash, bar ] };
    key <AB01> { [ z, Z ] }; key <AB02> { [ x, X ] }; key <AB03> { [ c, C ] };
    key <AB04> { [ v, V ] }; key <AB05> { [ b, B ] }; key <AB06> { [ n, N ] };
    key <AB07> { [ m, M ] }; key <AB08> { [ comma, less ] };
    key <AB09> { [ period, greater ] }; key <AB10> { [ slash, question ] };
    key <RTSH> { [ Shift_R ] }; key <LALT> { [ Alt_L ] }; key <SPCE> { [ space ] };
    key <FK01> { [ F1 ] }; key <FK02> { [ F2 ] }; key <FK03> { [ F3 ] };
    key <FK04> { [ F4 ] }; key <FK05> { [ F5 ] }; key <FK06> { [ F6 ] };
    key <FK07> { [ F7 ] }; key <FK08> { [ F8 ] }; key <FK09> { [ F9 ] };
    key <FK10> { [ F10 ] }; key <FK11> { [ F11 ] }; key <FK12> { [ F12 ] };
    key <HOME> { [ Home ] }; key <UP> { [ Up ] }; key <PGUP> { [ Prior ] };
    key <LEFT> { [ Left ] }; key <RGHT> { [ Right ] }; key <END> { [ End ] };
    key <DOWN> { [ Down ] }; key <PGDN> { [ Next ] }; key <INS> { [ Insert ] };
    key <DELE> { [ Delete ] }; key <LWIN> { [ Super_L ] };
    modifier_map Shift { <LFSH>, <RTSH> };
    modifier_map Control { <LCTL> };
    modifier_map Mod1 { <LALT> };
    modifier_map Mod4 { <LWIN> };
};
};
"""


def pack_wl_string(text: str) -> bytes:
    raw = text.encode("utf-8") + b"\x00"
    pad = (-len(raw)) % 4
    return struct.pack("<I", len(raw)) + raw + (b"\x00" * pad)


def pack_msg(obj_id: int, opcode: int, payload: bytes = b"") -> bytes:
    size = 8 + len(payload)
    return struct.pack("<II", obj_id, (size << 16) | opcode) + payload


class WaylandVirtualInput:
    def __init__(self) -> None:
        runtime_dir = os.environ.get("XDG_RUNTIME_DIR", "")
        display = os.environ.get("WAYLAND_DISPLAY", "wayland-0")
        sock_path = os.path.join(runtime_dir, display)
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(sock_path)
        self.sock.settimeout(0.5)
        self.next_id = 2
        self.globals: dict[str, tuple[int, int]] = {}
        self.pointer_id: int | None = None
        self.keyboard_id: int | None = None
        self._init_protocol()

    def _alloc_id(self) -> int:
        oid = self.next_id
        self.next_id += 1
        return oid

    def _send(self, data: bytes, fds: list[int] | None = None) -> None:
        if fds:
            ancdata = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", fds))]
            self.sock.sendmsg([data], ancdata)
        else:
            self.sock.sendall(data)

    def _roundtrip(self) -> list[tuple[int, int, bytes]]:
        cb_id = self._alloc_id()
        self._send(pack_msg(1, 0, struct.pack("<I", cb_id)))  # wl_display.sync
        events: list[tuple[int, int, bytes]] = []
        buf = b""
        done = False
        while not done:
            try:
                chunk = self.sock.recv(65536)
            except TimeoutError:
                break
            if not chunk:
                break
            buf += chunk
            off = 0
            while off + 8 <= len(buf):
                obj_id, size_op = struct.unpack_from("<II", buf, off)
                size = size_op >> 16
                op = size_op & 0xFFFF
                if size < 8 or off + size > len(buf):
                    break
                payload = buf[off + 8 : off + size]
                events.append((obj_id, op, payload))
                if obj_id == cb_id and op == 0:
                    done = True
                off += size
            buf = buf[off:]
        return events

    def _bind(self, iface: str, max_ver: int) -> int | None:
        if iface not in self.globals:
            return None
        name, ver = self.globals[iface]
        use_ver = min(ver, max_ver)
        new_id = self._alloc_id()
        payload = (
            struct.pack("<I", name)
            + pack_wl_string(iface)
            + struct.pack("<II", use_ver, new_id)
        )
        self._send(pack_msg(self.registry_id, 0, payload))
        return new_id

    def _init_protocol(self) -> None:
        self.registry_id = self._alloc_id()
        self._send(pack_msg(1, 1, struct.pack("<I", self.registry_id)))
        for obj_id, op, payload in self._roundtrip():
            if obj_id == self.registry_id and op == 0 and len(payload) >= 12:
                name, slen = struct.unpack_from("<II", payload, 0)
                iface = payload[8 : 8 + slen - 1].decode("utf-8", "ignore")
                ver_off = 8 + ((slen + 3) & ~3)
                ver = struct.unpack_from("<I", payload, ver_off)[0]
                self.globals[iface] = (name, ver)

        seat_id = self._bind("wl_seat", 5)

        # Bind virtual pointer manager -> create virtual pointer
        vpm_id = self._bind("zwlr_virtual_pointer_manager_v1", 2)
        if vpm_id is not None:
            self.pointer_id = self._alloc_id()
            # opcode 0: create_virtual_pointer(seat=0, id)
            self._send(pack_msg(vpm_id, 0, struct.pack("<II", 0, self.pointer_id)))

        # Bind virtual keyboard manager -> create virtual keyboard + send keymap
        vkm_id = self._bind("zwp_virtual_keyboard_manager_v1", 1)
        if vkm_id is not None and seat_id is not None:
            self.keyboard_id = self._alloc_id()
            self._send(pack_msg(vkm_id, 0, struct.pack("<II", seat_id, self.keyboard_id)))
            km_bytes = MINIMAL_XKB_KEYMAP.encode("utf-8") + b"\x00"
            with tempfile.TemporaryFile() as f:
                f.write(km_bytes)
                f.flush()
                os.lseek(f.fileno(), 0, os.SEEK_SET)
                # opcode 0: keymap(format=1 [xkb_v1], size) + fd via SCM_RIGHTS
                self._send(
                    pack_msg(self.keyboard_id, 0, struct.pack("<II", 1, len(km_bytes))),
                    fds=[f.fileno()],
                )

        self._roundtrip()

    def _now_ms(self) -> int:
        return int(time.monotonic() * 1000) & 0xFFFFFFFF

    def move_abs(self, x: int, y: int, width: int, height: int) -> None:
        if self.pointer_id is None:
            raise RuntimeError("zwlr_virtual_pointer_manager_v1 unavailable")
        cx = max(0, min(width - 1, int(x)))
        cy = max(0, min(height - 1, int(y)))
        t = self._now_ms()
        self._send(
            pack_msg(self.pointer_id, 1, struct.pack("<IIIII", t, cx, cy, width, height))
            + pack_msg(self.pointer_id, 4)
        )
        self._roundtrip()

    def click(self, x: int, y: int, width: int, height: int, button: str = "left", clicks: int = 1) -> None:
        self.move_abs(x, y, width, height)
        btn = BTN_RIGHT if button == "right" else BTN_MIDDLE if button == "middle" else BTN_LEFT
        for i in range(max(1, min(3, clicks))):
            t = self._now_ms()
            self._send(
                pack_msg(self.pointer_id, 2, struct.pack("<III", t, btn, 1))
                + pack_msg(self.pointer_id, 4)
            )
            self._roundtrip()
            time.sleep(0.025)
            t2 = self._now_ms()
            self._send(
                pack_msg(self.pointer_id, 2, struct.pack("<III", t2, btn, 0))
                + pack_msg(self.pointer_id, 4)
            )
            self._roundtrip()
            if i < clicks - 1:
                time.sleep(0.055)

    def drag(self, fx: int, fy: int, tx: int, ty: int, width: int, height: int) -> None:
        self.move_abs(fx, fy, width, height)
        t = self._now_ms()
        self._send(
            pack_msg(self.pointer_id, 2, struct.pack("<III", t, BTN_LEFT, 1))
            + pack_msg(self.pointer_id, 4)
        )
        self._roundtrip()
        steps = 10
        for s in range(1, steps + 1):
            nx = int(fx + (tx - fx) * (s / steps))
            ny = int(fy + (ty - fy) * (s / steps))
            self.move_abs(nx, ny, width, height)
            time.sleep(0.012)
        t2 = self._now_ms()
        self._send(
            pack_msg(self.pointer_id, 2, struct.pack("<III", t2, BTN_LEFT, 0))
            + pack_msg(self.pointer_id, 4)
        )
        self._roundtrip()

    def scroll(self, delta_x: int, delta_y: int) -> None:
        if self.pointer_id is None:
            raise RuntimeError("zwlr_virtual_pointer_manager_v1 unavailable")
        t = self._now_ms()
        msgs = [pack_msg(self.pointer_id, 5, struct.pack("<I", 0))]  # axis_source = wheel
        if delta_y != 0:
            val = int(round((delta_y / 12.0) * 256))
            disc = 3 if delta_y > 0 else -3
            msgs.append(pack_msg(self.pointer_id, 7, struct.pack("<IIii", t, 0, val, disc)))
        if delta_x != 0:
            val = int(round((delta_x / 12.0) * 256))
            disc = 3 if delta_x > 0 else -3
            msgs.append(pack_msg(self.pointer_id, 7, struct.pack("<IIii", t, 1, val, disc)))
        msgs.append(pack_msg(self.pointer_id, 4))  # frame
        self._send(b"".join(msgs))
        self._roundtrip()

    def press_key(self, key: str, modifiers: list[str] | None = None) -> None:
        if self.keyboard_id is None:
            raise RuntimeError("zwp_virtual_keyboard_manager_v1 unavailable")
        code = EVDEV_KEYS.get(key.lower().strip())
        if code is None:
            raise ValueError(f"Unsupported key: {key}")
        mods = 0
        for m in modifiers or []:
            mods |= MOD_BITS.get(m.lower().strip(), 0)
        t = self._now_ms()
        if mods:
            self._send(pack_msg(self.keyboard_id, 2, struct.pack("<IIII", mods, 0, 0, 0)))
        self._send(pack_msg(self.keyboard_id, 1, struct.pack("<III", t, code, 1)))
        self._roundtrip()
        time.sleep(0.018)
        t2 = self._now_ms()
        self._send(pack_msg(self.keyboard_id, 1, struct.pack("<III", t2, code, 0)))
        if mods:
            self._send(pack_msg(self.keyboard_id, 2, struct.pack("<IIII", 0, 0, 0, 0)))
        self._roundtrip()

    def type_text(self, text: str, is_terminal: bool = False) -> None:
        if not text:
            return
        # Layout-independent Unicode typing via wl-copy + real virtual keyboard Ctrl+V
        subprocess.run(["wl-copy", "--", text], check=True, timeout=2)
        time.sleep(0.03)
        mods = ["ctrl", "shift"] if is_terminal else ["ctrl"]
        self.press_key("v", mods)


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def main() -> None:
    inp = WaylandVirtualInput()
    emit({
        "event": "ready",
        "pointer": inp.pointer_id is not None,
        "keyboard": inp.keyboard_id is not None,
    })

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            cmd = req.get("cmd")
            if cmd == "ping":
                emit({"id": req_id, "ok": True})
            elif cmd == "move":
                inp.move_abs(req["x"], req["y"], req["width"], req["height"])
                emit({"id": req_id, "ok": True})
            elif cmd == "click":
                inp.click(
                    req["x"], req["y"], req["width"], req["height"],
                    req.get("button", "left"), int(req.get("clicks", 1))
                )
                emit({"id": req_id, "ok": True})
            elif cmd == "drag":
                inp.drag(req["fromX"], req["fromY"], req["toX"], req["toY"], req["width"], req["height"])
                emit({"id": req_id, "ok": True})
            elif cmd == "scroll":
                inp.scroll(int(req.get("deltaX", 0)), int(req.get("deltaY", 0)))
                emit({"id": req_id, "ok": True})
            elif cmd == "key":
                inp.press_key(req["key"], req.get("modifiers", []))
                emit({"id": req_id, "ok": True})
            elif cmd == "type":
                inp.type_text(req["text"], bool(req.get("isTerminal", False)))
                emit({"id": req_id, "ok": True})
            else:
                emit({"id": req_id, "error": f"Unknown cmd: {cmd}"})
        except Exception as exc:
            emit({"id": req_id, "error": str(exc)})


if __name__ == "__main__":
    main()
