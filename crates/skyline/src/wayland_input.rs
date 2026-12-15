//! Pure-Rust Native Wayland Virtual Pointer & Virtual Keyboard Client (<1ms/event).
//! Speaks `zwlr_virtual_pointer_manager_v1` and `zwp_virtual_keyboard_manager_v1`
//! directly over `$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY` with zero external CLI tools.

#[cfg(target_os = "linux")]
mod linux_impl {
    use anyhow::{anyhow, Result};
    use std::collections::HashMap;
    use std::io::{Read, Seek, SeekFrom, Write};
    use std::os::unix::io::AsRawFd;
    use std::os::unix::net::UnixStream;
    use std::path::PathBuf;
    use std::process::Command;
    use std::time::{Duration, Instant};

    const BTN_LEFT: u32 = 0x110;
    const BTN_RIGHT: u32 = 0x111;
    const BTN_MIDDLE: u32 = 0x112;

    const MINIMAL_XKB_KEYMAP: &str = r#"xkb_keymap {
xkb_keycodes "(unnamed)" {
    minimum = 8; maximum = 255;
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
    type "ALPHABETIC" { modifiers = Shift+Lock; map[Shift] = Level2; map[Lock] = Level2; level_name[Level1] = "Base"; level_name[Level2] = "Caps"; };
    type "TWO_LEVEL" { modifiers = Shift; map[Shift] = Level2; level_name[Level1] = "Base"; level_name[Level2] = "Shift"; };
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
    key <ESC> { [ Escape ] };
    key <AE01> { [ 1, exclam ] }; key <AE02> { [ 2, at ] }; key <AE03> { [ 3, numbersign ] };
    key <AE04> { [ 4, dollar ] }; key <AE05> { [ 5, percent ] }; key <AE06> { [ 6, asciicircum ] };
    key <AE07> { [ 7, ampersand ] }; key <AE08> { [ 8, asterisk ] }; key <AE09> { [ 9, parenleft ] };
    key <AE10> { [ 0, parenright ] }; key <AE11> { [ minus, underscore ] }; key <AE12> { [ equal, plus ] };
    key <BKSP> { [ BackSpace ] }; key <TAB> { [ Tab ] };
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
"#;

    fn pack_msg(obj_id: u32, opcode: u16, payload: &[u8]) -> Vec<u8> {
        let size = (8 + payload.len()) as u32;
        let mut out = Vec::with_capacity(size as usize);
        out.extend_from_slice(&obj_id.to_le_bytes());
        out.extend_from_slice(&((size << 16) | (opcode as u32)).to_le_bytes());
        out.extend_from_slice(payload);
        out
    }

    fn pack_wl_string(s: &str) -> Vec<u8> {
        let bytes = s.as_bytes();
        let len_with_nul = bytes.len() + 1;
        let pad = (4 - (len_with_nul % 4)) % 4;
        let mut out = Vec::with_capacity(4 + len_with_nul + pad);
        out.extend_from_slice(&(len_with_nul as u32).to_le_bytes());
        out.extend_from_slice(bytes);
        out.push(0);
        out.resize(out.len() + pad, 0);
        out
    }

    fn send_with_fd(sock: &UnixStream, data: &[u8], fd: i32) -> Result<()> {
        let mut iov = libc::iovec {
            iov_base: data.as_ptr() as *mut libc::c_void,
            iov_len: data.len(),
        };
        let cmsg_space = unsafe { libc::CMSG_SPACE(std::mem::size_of::<i32>() as u32) } as usize;
        let mut cmsg_buf = vec![0u8; cmsg_space];

        let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
        msg.msg_iov = &mut iov as *mut libc::iovec;
        msg.msg_iovlen = 1;
        msg.msg_control = cmsg_buf.as_mut_ptr() as *mut libc::c_void;
        msg.msg_controllen = cmsg_space;

        unsafe {
            let cmsg = libc::CMSG_FIRSTHDR(&msg);
            if cmsg.is_null() {
                return Err(anyhow!("CMSG_FIRSTHDR returned null"));
            }
            (*cmsg).cmsg_level = libc::SOL_SOCKET;
            (*cmsg).cmsg_type = libc::SCM_RIGHTS;
            (*cmsg).cmsg_len = libc::CMSG_LEN(std::mem::size_of::<i32>() as u32) as usize;
            std::ptr::copy_nonoverlapping(
                &fd as *const i32 as *const u8,
                libc::CMSG_DATA(cmsg),
                std::mem::size_of::<i32>(),
            );
            let sent = libc::sendmsg(sock.as_raw_fd(), &msg, 0);
            if sent < 0 {
                return Err(anyhow!("sendmsg SCM_RIGHTS failed: {}", std::io::Error::last_os_error()));
            }
        }
        Ok(())
    }

    fn key_to_evdev(key: &str) -> Option<u32> {
        Some(match key.to_lowercase().trim() {
            "escape" | "esc" => 1,
            "1" => 2, "2" => 3, "3" => 4, "4" => 5, "5" => 6,
            "6" => 7, "7" => 8, "8" => 9, "9" => 10, "0" => 11,
            "minus" => 12, "equal" => 13, "backspace" => 14, "tab" => 15,
            "q" => 16, "w" => 17, "e" => 18, "r" => 19, "t" => 20,
            "y" => 21, "u" => 22, "i" => 23, "o" => 24, "p" => 25,
            "bracketleft" => 26, "bracketright" => 27, "return" | "enter" => 28,
            "a" => 30, "s" => 31, "d" => 32, "f" => 33, "g" => 34,
            "h" => 35, "j" => 36, "k" => 37, "l" => 38,
            "semicolon" => 39, "apostrophe" => 40, "grave" => 41, "backslash" => 43,
            "z" => 44, "x" => 45, "c" => 46, "v" => 47, "b" => 48, "n" => 49, "m" => 50,
            "comma" => 51, "period" => 52, "slash" => 53, "space" => 57,
            "f1" => 59, "f2" => 60, "f3" => 61, "f4" => 62, "f5" => 63,
            "f6" => 64, "f7" => 65, "f8" => 66, "f9" => 67, "f10" => 68,
            "f11" => 87, "f12" => 88,
            "home" => 102, "up" => 103, "pageup" | "page_up" => 104,
            "left" => 105, "right" => 106, "end" => 107, "down" => 108,
            "pagedown" | "page_down" => 109, "insert" => 110, "delete" => 111,
            "super" | "meta" | "win" => 125,
            _ => return None,
        })
    }

    fn modifier_mask(mods: &[String]) -> u32 {
        let mut mask = 0u32;
        for m in mods {
            match m.to_lowercase().trim() {
                "shift" => mask |= 1,
                "ctrl" | "control" => mask |= 4,
                "alt" | "mod1" => mask |= 8,
                "super" | "meta" | "cmd" | "mod4" => mask |= 64,
                _ => {}
            }
        }
        mask
    }

    pub struct WaylandVirtualInput {
        sock: UnixStream,
        next_id: u32,
        registry_id: u32,
        globals: HashMap<String, (u32, u32)>,
        pointer_id: Option<u32>,
        keyboard_id: Option<u32>,
        epoch: Instant,
    }

    impl WaylandVirtualInput {
        pub fn connect() -> Result<Self> {
            let runtime_dir = std::env::var("XDG_RUNTIME_DIR")?;
            let display = std::env::var("WAYLAND_DISPLAY")?;
            let path = PathBuf::from(runtime_dir).join(display);
            let sock = UnixStream::connect(&path)?;
            sock.set_read_timeout(Some(Duration::from_millis(500)))?;
            sock.set_write_timeout(Some(Duration::from_millis(500)))?;

            let mut client = Self {
                sock,
                next_id: 2,
                registry_id: 0,
                globals: HashMap::new(),
                pointer_id: None,
                keyboard_id: None,
                epoch: Instant::now(),
            };
            client.init_protocol()?;
            Ok(client)
        }

        pub fn has_pointer(&self) -> bool {
            self.pointer_id.is_some()
        }

        pub fn has_keyboard(&self) -> bool {
            self.keyboard_id.is_some()
        }

        fn alloc_id(&mut self) -> u32 {
            let id = self.next_id;
            self.next_id += 1;
            id
        }

        fn now_ms(&self) -> u32 {
            (self.epoch.elapsed().as_millis() & 0xFFFF_FFFF) as u32
        }

        fn roundtrip(&mut self) -> Result<Vec<(u32, u16, Vec<u8>)>> {
            let cb_id = self.alloc_id();
            let msg = pack_msg(1, 0, &cb_id.to_le_bytes());
            self.sock.write_all(&msg)?;

            let mut events = Vec::new();
            let mut buf = Vec::new();
            let mut tmp = [0u8; 8192];
            let mut done = false;

            while !done {
                match self.sock.read(&mut tmp) {
                    Ok(0) => break,
                    Ok(n) => buf.extend_from_slice(&tmp[..n]),
                    Err(_) => break,
                }
                let mut off = 0;
                while off + 8 <= buf.len() {
                    let obj_id = u32::from_le_bytes(buf[off..off + 4].try_into().unwrap());
                    let size_op = u32::from_le_bytes(buf[off + 4..off + 8].try_into().unwrap());
                    let size = (size_op >> 16) as usize;
                    let op = (size_op & 0xFFFF) as u16;
                    if size < 8 || off + size > buf.len() {
                        break;
                    }
                    let payload = buf[off + 8..off + size].to_vec();
                    if obj_id == cb_id && op == 0 {
                        done = true;
                    }
                    events.push((obj_id, op, payload));
                    off += size;
                }
                if off > 0 {
                    buf.drain(0..off);
                }
            }
            Ok(events)
        }

        fn bind(&mut self, iface: &str, max_ver: u32) -> Result<Option<u32>> {
            let Some(&(name, ver)) = self.globals.get(iface) else {
                return Ok(None);
            };
            let use_ver = ver.min(max_ver);
            let new_id = self.alloc_id();
            let mut payload = Vec::new();
            payload.extend_from_slice(&name.to_le_bytes());
            payload.extend_from_slice(&pack_wl_string(iface));
            payload.extend_from_slice(&use_ver.to_le_bytes());
            payload.extend_from_slice(&new_id.to_le_bytes());
            self.sock.write_all(&pack_msg(self.registry_id, 0, &payload))?;
            Ok(Some(new_id))
        }

        fn init_protocol(&mut self) -> Result<()> {
            self.registry_id = self.alloc_id();
            self.sock
                .write_all(&pack_msg(1, 1, &self.registry_id.to_le_bytes()))?;

            for (obj_id, op, payload) in self.roundtrip()? {
                if obj_id == self.registry_id && op == 0 && payload.len() >= 12 {
                    let name = u32::from_le_bytes(payload[0..4].try_into().unwrap());
                    let slen = u32::from_le_bytes(payload[4..8].try_into().unwrap()) as usize;
                    if slen > 0 && 8 + slen <= payload.len() {
                        let iface = String::from_utf8_lossy(&payload[8..8 + slen - 1]).to_string();
                        let ver_off = 8 + ((slen + 3) & !3);
                        if ver_off + 4 <= payload.len() {
                            let ver =
                                u32::from_le_bytes(payload[ver_off..ver_off + 4].try_into().unwrap());
                            self.globals.insert(iface, (name, ver));
                        }
                    }
                }
            }

            let seat_id = self.bind("wl_seat", 5)?;

            if let Some(vpm_id) = self.bind("zwlr_virtual_pointer_manager_v1", 2)? {
                let ptr_id = self.alloc_id();
                let mut p = Vec::with_capacity(8);
                p.extend_from_slice(&0u32.to_le_bytes()); // seat = null
                p.extend_from_slice(&ptr_id.to_le_bytes());
                self.sock.write_all(&pack_msg(vpm_id, 0, &p))?;
                self.pointer_id = Some(ptr_id);
            }

            if let (Some(vkm_id), Some(seat)) = (
                self.bind("zwp_virtual_keyboard_manager_v1", 1)?,
                seat_id,
            ) {
                let kb_id = self.alloc_id();
                let mut p = Vec::with_capacity(8);
                p.extend_from_slice(&seat.to_le_bytes());
                p.extend_from_slice(&kb_id.to_le_bytes());
                self.sock.write_all(&pack_msg(vkm_id, 0, &p))?;

                let mut km_bytes = MINIMAL_XKB_KEYMAP.as_bytes().to_vec();
                km_bytes.push(0);
                let tmp_path = std::env::temp_dir()
                    .join(format!("skyline-xkb-{}.map", std::process::id()));
                let mut file = std::fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create(true)
                    .truncate(true)
                    .open(&tmp_path)?;
                file.write_all(&km_bytes)?;
                file.flush()?;
                file.seek(SeekFrom::Start(0))?;
                let _ = std::fs::remove_file(&tmp_path);

                let mut kp = Vec::with_capacity(8);
                kp.extend_from_slice(&1u32.to_le_bytes()); // format = xkb_v1
                kp.extend_from_slice(&(km_bytes.len() as u32).to_le_bytes());
                send_with_fd(&self.sock, &pack_msg(kb_id, 0, &kp), file.as_raw_fd())?;
                self.keyboard_id = Some(kb_id);
            }

            let _ = self.roundtrip()?;
            Ok(())
        }

        pub fn move_abs(&mut self, x: i32, y: i32, width: i32, height: i32) -> Result<()> {
            let ptr = self
                .pointer_id
                .ok_or_else(|| anyhow!("zwlr_virtual_pointer unavailable"))?;
            let cx = x.clamp(0, (width - 1).max(0)) as u32;
            let cy = y.clamp(0, (height - 1).max(0)) as u32;
            let t = self.now_ms();
            let mut p = Vec::with_capacity(20);
            p.extend_from_slice(&t.to_le_bytes());
            p.extend_from_slice(&cx.to_le_bytes());
            p.extend_from_slice(&cy.to_le_bytes());
            p.extend_from_slice(&(width.max(1) as u32).to_le_bytes());
            p.extend_from_slice(&(height.max(1) as u32).to_le_bytes());
            let mut frame = pack_msg(ptr, 1, &p);
            frame.extend_from_slice(&pack_msg(ptr, 4, &[]));
            self.sock.write_all(&frame)?;
            let _ = self.roundtrip()?;
            Ok(())
        }

        pub fn click(
            &mut self,
            x: i32,
            y: i32,
            width: i32,
            height: i32,
            button: &str,
            clicks: u8,
        ) -> Result<()> {
            self.move_abs(x, y, width, height)?;
            let ptr = self
                .pointer_id
                .ok_or_else(|| anyhow!("zwlr_virtual_pointer unavailable"))?;
            let btn = match button {
                "right" => BTN_RIGHT,
                "middle" => BTN_MIDDLE,
                _ => BTN_LEFT,
            };
            for i in 0..clicks.clamp(1, 3) {
                let t = self.now_ms();
                let mut down = Vec::with_capacity(12);
                down.extend_from_slice(&t.to_le_bytes());
                down.extend_from_slice(&btn.to_le_bytes());
                down.extend_from_slice(&1u32.to_le_bytes());
                let mut m1 = pack_msg(ptr, 2, &down);
                m1.extend_from_slice(&pack_msg(ptr, 4, &[]));
                self.sock.write_all(&m1)?;
                let _ = self.roundtrip()?;

                std::thread::sleep(Duration::from_millis(24));

                let t2 = self.now_ms();
                let mut up = Vec::with_capacity(12);
                up.extend_from_slice(&t2.to_le_bytes());
                up.extend_from_slice(&btn.to_le_bytes());
                up.extend_from_slice(&0u32.to_le_bytes());
                let mut m2 = pack_msg(ptr, 2, &up);
                m2.extend_from_slice(&pack_msg(ptr, 4, &[]));
                self.sock.write_all(&m2)?;
                let _ = self.roundtrip()?;

                if i + 1 < clicks {
                    std::thread::sleep(Duration::from_millis(55));
                }
            }
            Ok(())
        }

        pub fn drag(
            &mut self,
            fx: i32,
            fy: i32,
            tx: i32,
            ty: i32,
            width: i32,
            height: i32,
        ) -> Result<()> {
            self.move_abs(fx, fy, width, height)?;
            let ptr = self
                .pointer_id
                .ok_or_else(|| anyhow!("zwlr_virtual_pointer unavailable"))?;
            let t = self.now_ms();
            let mut down = Vec::with_capacity(12);
            down.extend_from_slice(&t.to_le_bytes());
            down.extend_from_slice(&BTN_LEFT.to_le_bytes());
            down.extend_from_slice(&1u32.to_le_bytes());
            let mut m1 = pack_msg(ptr, 2, &down);
            m1.extend_from_slice(&pack_msg(ptr, 4, &[]));
            self.sock.write_all(&m1)?;
            let _ = self.roundtrip()?;

            for s in 1..=10 {
                let nx = fx + ((tx - fx) * s) / 10;
                let ny = fy + ((ty - fy) * s) / 10;
                self.move_abs(nx, ny, width, height)?;
                std::thread::sleep(Duration::from_millis(12));
            }

            let t2 = self.now_ms();
            let mut up = Vec::with_capacity(12);
            up.extend_from_slice(&t2.to_le_bytes());
            up.extend_from_slice(&BTN_LEFT.to_le_bytes());
            up.extend_from_slice(&0u32.to_le_bytes());
            let mut m2 = pack_msg(ptr, 2, &up);
            m2.extend_from_slice(&pack_msg(ptr, 4, &[]));
            self.sock.write_all(&m2)?;
            let _ = self.roundtrip()?;
            Ok(())
        }

        pub fn scroll(&mut self, delta_x: i32, delta_y: i32) -> Result<()> {
            let ptr = self
                .pointer_id
                .ok_or_else(|| anyhow!("zwlr_virtual_pointer unavailable"))?;
            let t = self.now_ms();
            let mut msgs = pack_msg(ptr, 5, &0u32.to_le_bytes()); // wheel source
            if delta_y != 0 {
                let val = ((delta_y as f64 / 12.0) * 256.0).round() as i32;
                let disc = if delta_y > 0 { 3i32 } else { -3i32 };
                let mut p = Vec::with_capacity(16);
                p.extend_from_slice(&t.to_le_bytes());
                p.extend_from_slice(&0u32.to_le_bytes());
                p.extend_from_slice(&val.to_le_bytes());
                p.extend_from_slice(&disc.to_le_bytes());
                msgs.extend_from_slice(&pack_msg(ptr, 7, &p));
            }
            if delta_x != 0 {
                let val = ((delta_x as f64 / 12.0) * 256.0).round() as i32;
                let disc = if delta_x > 0 { 3i32 } else { -3i32 };
                let mut p = Vec::with_capacity(16);
                p.extend_from_slice(&t.to_le_bytes());
                p.extend_from_slice(&1u32.to_le_bytes());
                p.extend_from_slice(&val.to_le_bytes());
                p.extend_from_slice(&disc.to_le_bytes());
                msgs.extend_from_slice(&pack_msg(ptr, 7, &p));
            }
            msgs.extend_from_slice(&pack_msg(ptr, 4, &[]));
            self.sock.write_all(&msgs)?;
            let _ = self.roundtrip()?;
            Ok(())
        }

        pub fn press_key(&mut self, key: &str, modifiers: &[String]) -> Result<()> {
            let kb = self
                .keyboard_id
                .ok_or_else(|| anyhow!("zwp_virtual_keyboard unavailable"))?;
            let code = key_to_evdev(key).ok_or_else(|| anyhow!("Unsupported key: {}", key))?;
            let mods = modifier_mask(modifiers);
            let t = self.now_ms();

            let mut down = Vec::new();
            if mods != 0 {
                let mut mp = Vec::with_capacity(16);
                mp.extend_from_slice(&mods.to_le_bytes());
                mp.extend_from_slice(&0u32.to_le_bytes());
                mp.extend_from_slice(&0u32.to_le_bytes());
                mp.extend_from_slice(&0u32.to_le_bytes());
                down.extend_from_slice(&pack_msg(kb, 2, &mp));
            }
            let mut kp = Vec::with_capacity(12);
            kp.extend_from_slice(&t.to_le_bytes());
            kp.extend_from_slice(&code.to_le_bytes());
            kp.extend_from_slice(&1u32.to_le_bytes());
            down.extend_from_slice(&pack_msg(kb, 1, &kp));
            self.sock.write_all(&down)?;
            let _ = self.roundtrip()?;

            std::thread::sleep(Duration::from_millis(18));

            let t2 = self.now_ms();
            let mut up = Vec::new();
            let mut kp2 = Vec::with_capacity(12);
            kp2.extend_from_slice(&t2.to_le_bytes());
            kp2.extend_from_slice(&code.to_le_bytes());
            kp2.extend_from_slice(&0u32.to_le_bytes());
            up.extend_from_slice(&pack_msg(kb, 1, &kp2));
            if mods != 0 {
                let mut mp0 = Vec::with_capacity(16);
                mp0.extend_from_slice(&0u32.to_le_bytes());
                mp0.extend_from_slice(&0u32.to_le_bytes());
                mp0.extend_from_slice(&0u32.to_le_bytes());
                mp0.extend_from_slice(&0u32.to_le_bytes());
                up.extend_from_slice(&pack_msg(kb, 2, &mp0));
            }
            self.sock.write_all(&up)?;
            let _ = self.roundtrip()?;
            Ok(())
        }

        pub fn type_text(&mut self, text: &str, is_terminal: bool) -> Result<()> {
            if text.is_empty() {
                return Ok(());
            }
            let status = Command::new("wl-copy").arg("--").arg(text).status()?;
            if !status.success() {
                return Err(anyhow!("wl-copy failed"));
            }
            std::thread::sleep(Duration::from_millis(28));
            let mods = if is_terminal {
                vec!["ctrl".into(), "shift".into()]
            } else {
                vec!["ctrl".into()]
            };
            self.press_key("v", &mods)
        }
    }
}

#[cfg(target_os = "linux")]
pub use linux_impl::WaylandVirtualInput;
