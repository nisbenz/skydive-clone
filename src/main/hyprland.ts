import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function isHyprlandSession(): boolean {
  return (
    process.platform === "linux" &&
    (process.env["XDG_CURRENT_DESKTOP"]?.toLowerCase().includes("hyprland") ||
      Boolean(process.env["HYPRLAND_INSTANCE_SIGNATURE"]))
  );
}

async function runHyprctl(args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("hyprctl", args, { timeout: 1500 });
    return stdout.trim();
  } catch {
    return null;
  }
}

export interface HyprMonitorArea {
  x: number;
  y: number;
  width: number;
  height: number;
  reservedTop: number;
  reservedBottom: number;
  reservedLeft: number;
  reservedRight: number;
}

export async function getHyprlandWorkArea(): Promise<HyprMonitorArea | null> {
  if (!isHyprlandSession()) return null;
  const raw = await runHyprctl(["monitors", "-j"]);
  if (!raw) return null;
  try {
    const monitors = JSON.parse(raw) as Array<{
      x: number;
      y: number;
      width: number;
      height: number;
      scale: number;
      focused: boolean;
      reserved?: [number, number, number, number];
    }>;
    const m = monitors.find((item) => item.focused) ?? monitors[0];
    if (!m) return null;
    const scale = m.scale || 1;
    const [rLeft, rTop, rRight, rBottom] = m.reserved ?? [0, 0, 0, 0];
    return {
      x: m.x,
      y: m.y,
      width: Math.round(m.width / scale),
      height: Math.round(m.height / scale),
      reservedLeft: rLeft,
      reservedTop: rTop,
      reservedRight: rRight,
      reservedBottom: rBottom,
    };
  } catch {
    return null;
  }
}

/**
 * Registers runtime-only Hyprland window rules (never edits user config files!)
 * so the Skyline Widget floats, pins across workspaces, has zero tiling borders,
 * and inherits Hyprland's real compositor Liquid Glass blur behind its rounded pill.
 */
export async function registerHyprlandWindowRules(): Promise<void> {
  if (!isHyprlandSession()) return;

  // Hyprland 0.57+ Lua API (`hyprctl eval`) — Widget ONLY (no full-screen overlay window)
  const luaRules = `
    if hl and hl.window_rule then
      hl.window_rule({
        match = { title = "^Skyline Widget$" },
        float = true,
        pin = true,
        border_size = 0,
        decorate = false,
        rounding = 24,
        no_shadow = true,
      })
      hl.window_rule({
        match = { initial_title = "^Skyline Widget$" },
        float = true,
        pin = true,
        border_size = 0,
        decorate = false,
        rounding = 24,
        no_shadow = true,
      })
    end
  `;
  await runHyprctl(["eval", luaRules]);
}

/**
 * Ensures a specific Skyline window floats, pins, and sits at exact pixel coordinates
 * on Hyprland even if it spawned before rules applied or was resized.
 */
export async function positionHyprlandWindow(
  title: string,
  x: number,
  y: number,
  width: number,
  height: number,
  options: { pin?: boolean; focusable?: boolean; retries?: number } = {}
): Promise<boolean> {
  if (!isHyprlandSession()) return false;

  const maxAttempts = Math.max(1, options.retries ?? 5);
  let client:
    | {
        address: string;
        title: string;
        floating: boolean;
        pinned: boolean;
      }
    | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const rawClients = await runHyprctl(["clients", "-j"]);
    if (rawClients) {
      try {
        const clients = JSON.parse(rawClients) as Array<{
          address: string;
          title: string;
          floating: boolean;
          pinned: boolean;
        }>;
        client = clients.find((c) => c.title === title);
        if (client) break;
      } catch {
        // retry
      }
    }
    if (attempt + 1 < maxAttempts) {
      await new Promise((r) => setTimeout(r, 60));
    }
  }

  if (!client) return false;

  try {
    const sel = `address:${client.address}`;
    const rx = Math.round(x);
    const ry = Math.round(y);
    const rw = Math.round(width);
    const rh = Math.round(height);

    const luaCmds: string[] = [];
    if (!client.floating) {
      luaCmds.push(`hl.dispatch(hl.dsp.window.float({ action = "float", window = "${sel}" }))`);
    }
    if (options.pin !== false && !client.pinned) {
      luaCmds.push(`hl.dispatch(hl.dsp.window.pin({ window = "${sel}" }))`);
    }
    luaCmds.push(
      `hl.dispatch(hl.dsp.window.resize({ x = ${rw}, y = ${rh}, exact = true, window = "${sel}" }))`
    );
    luaCmds.push(
      `hl.dispatch(hl.dsp.window.move({ x = ${rx}, y = ${ry}, exact = true, window = "${sel}" }))`
    );

    const luaRes = await runHyprctl(["eval", luaCmds.join(" ; ")]);
    if (!luaRes || luaRes.startsWith("error")) {
      // Fallback for older pre-Lua Hyprland versions
      const batch: string[] = [];
      if (!client.floating) batch.push(`dispatch setfloating ${sel}`);
      if (options.pin !== false && !client.pinned) batch.push(`dispatch pin ${sel}`);
      batch.push(`dispatch resizewindowpixel exact ${rw} ${rh},${sel}`);
      batch.push(`dispatch movewindowpixel exact ${rx} ${ry},${sel}`);
      await runHyprctl(["--batch", batch.join(" ; ")]);
    }
    return true;
  } catch {
    return false;
  }
}
