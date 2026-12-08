const { AsyncDeviceDiscovery, Sonos } = require("sonos");

const SUPPORTED_CHARS = /[^A-Z0-9 !@#$%&*()\-+=:;',./?]/g;

let currentSnapshot = {
  connected: false,
  room: process.env.SONOS_ROOM || "",
  host: process.env.SONOS_SPEAKER_IP || "",
  state: "stopped",
  title: "",
  artist: "",
  album: "",
  updatedAt: null,
  error: null,
};

function parseTrackMetadata(track) {
  let title = String(track?.title || "").trim();
  let artist = String(track?.artist || "").trim();

  if (/\bTITLE[\s=]/i.test(title) && (title.includes("|") || /\bTYPE=/i.test(title))) {
    const tMatch = title.match(/\bTITLE[\s=]+(.*?)(?:\||(?=\s+\b(?:ARTIST|ALBUM|TYPE|ID|TIME)[\s=])|$)/i);
    const aMatch = title.match(/\bARTIST[\s=]+(.*?)(?:\||(?=\s+\b(?:TITLE|ALBUM|TYPE|ID|TIME)[\s=])|$)/i);
    title = tMatch ? tMatch[1].trim() : "";
    if (!artist && aMatch) artist = aMatch[1].trim();
  } else if (!artist && title.includes(" - ")) {
    const [a, ...rest] = title.split(" - ");
    artist = a.trim();
    title = rest.join(" - ").trim();
  }

  return { title, artist };
}

function sanitize(text) {
  return String(text || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[—–]/g, "-")
    .toUpperCase()
    .replace(SUPPORTED_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function wrapText(text, width, maxLines) {
  const clean = sanitize(text);
  if (!clean) return [];
  const words = clean.split(" ");
  const lines = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= width) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word.length > width ? word.slice(0, width) : word;
      if (lines.length >= maxLines) break;
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  return lines.slice(0, maxLines);
}

function centerLine(line, width) {
  const s = line.slice(0, width);
  const pad = Math.floor((width - s.length) / 2);
  return " ".repeat(Math.max(0, pad)) + s;
}

function formatSonosForBoard(snapshot = currentSnapshot, cols = 22, rows = 5) {
  if (!snapshot.connected) {
    return ["", centerLine("SEARCHING...", cols)].join("\n");
  }

  if (snapshot.state !== "playing" || !snapshot.title) {
    return "";
  }

  const artistLines = wrapText(snapshot.artist, cols, 2);
  const spacer = artistLines.length && rows >= 4 ? 1 : 0;
  const maxTitleLines = Math.max(1, rows - artistLines.length - spacer);
  const titleLines = wrapText(snapshot.title, cols, maxTitleLines);

  const block = [
    ...titleLines.map((l) => centerLine(l, cols)),
    ...(spacer ? [""] : []),
    ...artistLines.map((l) => centerLine(l, cols)),
  ].slice(0, rows);

  const topPad = Math.floor((rows - block.length) / 2);
  return [...Array(topPad).fill(""), ...block].join("\n");
}

async function resolveSpeaker({ speakerIp, roomName }) {
  if (speakerIp) {
    const device = new Sonos(speakerIp);
    let room = roomName || "";
    try {
      const desc = await device.deviceDescription();
      room = desc.roomName || room;
    } catch (_) {}
    console.log("Sonos pinned by IP:", room || "Unknown", speakerIp);
    return { device, room, host: speakerIp };
  }

  const discovery = new AsyncDeviceDiscovery();
  const devices = await discovery.discoverMultiple({ timeout: 5000 });
  if (!devices || !devices.length) throw new Error("No Sonos speakers found on LAN");

  const inspected = await Promise.all(
    devices.map(async (dev) => {
      let room = "";
      try {
        const desc = await dev.deviceDescription();
        room = (desc.roomName || "").trim();
      } catch (_) {}
      return { device: dev, room, host: dev.host };
    })
  );

  console.log("Sonos speakers found:", inspected.map((d) => `${d.room || "Unknown"} (${d.host})`).join(", "));

  if (roomName) {
    const target = roomName.trim().toLowerCase();
    const match =
      inspected.find((d) => d.room.toLowerCase() === target) ||
      inspected.find((d) => d.room.toLowerCase().includes(target));
    if (!match) {
      throw new Error(`Room "${roomName}" not found among: ${inspected.map((d) => d.room).join(", ")}`);
    }
    console.log("Sonos attached to:", match.room, match.host);
    return match;
  }

  for (const item of inspected) {
    try {
      if ((await item.device.getCurrentState()) === "playing") {
        console.log("Sonos attached to playing speaker:", item.room, item.host);
        return item;
      }
    } catch (_) {}
  }

  console.log("Sonos attached to:", inspected[0].room, inspected[0].host);
  return inspected[0];
}

function getSonosSnapshot() {
  return { ...currentSnapshot };
}

function startSonosWatcher({
  speakerIp = process.env.SONOS_SPEAKER_IP || "",
  roomName = process.env.SONOS_ROOM || "",
  intervalMs = Number(process.env.SONOS_POLL_MS) || 2500,
  onChange,
} = {}) {
  let device = null;
  let room = roomName;
  let host = speakerIp;
  let lastKey = "";
  let busy = false;

  async function poll() {
    if (busy) return;
    busy = true;
    try {
      if (!device) {
        const found = await resolveSpeaker({ speakerIp, roomName });
        device = found.device;
        room = found.room || room;
        host = found.host || host;
      }
      const [state, track] = await Promise.all([
        device.getCurrentState(),
        device.currentTrack(),
      ]);
      const next = {
        connected: true,
        room,
        host,
        state: state || "stopped",
        ...parseTrackMetadata(track),
        album: track?.album || "",
        updatedAt: new Date().toISOString(),
        error: null,
      };
      const key = `${next.connected}|${next.room}|${next.state}|${next.title}|${next.artist}|${next.album}`;
      currentSnapshot = next;
      if (key !== lastKey) {
        lastKey = key;
        onChange?.(getSonosSnapshot());
      }
    } catch (err) {
      device = null;
      const next = {
        ...currentSnapshot,
        connected: false,
        updatedAt: new Date().toISOString(),
        error: err?.message || "Sonos unreachable",
      };
      const key = `err|${next.error}`;
      currentSnapshot = next;
      if (key !== lastKey) {
        lastKey = key;
        onChange?.(getSonosSnapshot());
      }
    } finally {
      busy = false;
    }
  }

  poll();
  const timer = setInterval(poll, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

module.exports = { startSonosWatcher, getSonosSnapshot, formatSonosForBoard };