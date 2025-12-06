// Utils only used in the extension. Do not import this file in the preferences window because Shell is not available there.

import GLib from "gi://GLib";
import Soup from "gi://Soup";
import Shell from "gi://Shell";
import Gio from "gi://Gio";
import { errorLog, handleError } from "./common.js";

Gio._promisify(Gio.DBusProxy, "new", "new_finish");
Gio._promisify(
  Gio.File.prototype,
  "replace_contents_bytes_async",
  "replace_contents_finish"
);
Gio._promisify(Gio.File.prototype, "read_async", "read_finish");
Gio._promisify(
  Soup.Session.prototype,
  "send_and_read_async",
  "send_and_read_finish"
);
Gio._promisify(
  Gio.Subprocess.prototype,
  "wait_check_async",
  "wait_check_finish"
);

const logMsg = (msg) => {
  // console.error(`[MediaControls Canvas] ${msg}`); // for debugging
};

export const getAppInfoByIdAndEntry = (id, entry) => {
  const apps = Gio.AppInfo.get_all();
  for (const app of apps) {
    if (
      app.get_display_name() === entry ||
      app.get_id() === id ||
      app.get_name() === entry ||
      app.get_name() === id
    ) {
      return app;
    }
  }
  return null;
};

export const getAppByIdAndEntry = (id, entry) => {
  const appSystem = Shell.AppSystem.get_default();
  const runningApps = appSystem.get_running();
  const idResults = Shell.AppSystem.search(id ?? "");
  const entryResults = Shell.AppSystem.search(entry ?? "");

  if (entryResults?.length > 0) {
    const app = runningApps.find((app) =>
      entryResults[0].includes(app.get_id())
    );
    if (app != null) return app;
  }
  if (idResults?.length > 0) {
    const app = runningApps.find((app) => idResults[0].includes(app.get_id()));
    if (app != null) return app;
  }

  if (entry) {
    let app = appSystem.lookup_app(`${entry}.desktop`);
    if (app != null) return app;
    app = appSystem.lookup_app(entry);
    if (app != null) return app;
  }

  if (id) {
    let app = appSystem.lookup_app(`${id}.desktop`);
    if (app != null) return app;
    app = appSystem.lookup_app(id);
    if (app != null) return app;
  }

  return null;
};

export const getImage = async (url) => {
  if (url == null || url == "") {
    return null;
  }
  const encoder = new TextEncoder();
  const urlBytes = encoder.encode(url);
  const encodedUrl = GLib.base64_encode(urlBytes);
  const path = GLib.build_filenamev([
    GLib.get_user_cache_dir(),
    "mediacontrols@cliffniff.github.com",
    encodedUrl,
  ]);
  const exitCode = GLib.mkdir_with_parents(GLib.path_get_dirname(path), 493);
  if (exitCode === -1) {
    errorLog(`Failed to create cache directory: ${path}`);
    return null;
  }
  const file = Gio.File.new_for_path(path);
  if (file.query_exists(null)) {
    const stream = await file.read_async(null, null).catch(handleError);
    if (stream == null) {
      errorLog(`Failed to load image from cache: ${encodedUrl}`);
      return null;
    }
    return stream;
  } else {
    const uri = GLib.Uri.parse(url, GLib.UriFlags.NONE);
    if (uri == null) {
      return null;
    }
    const scheme = uri.get_scheme();
    if (scheme === "file") {
      const file = Gio.File.new_for_uri(uri.to_string());
      if (file.query_exists(null) === false) {
        return null;
      }
      const stream = await file.read_async(null, null).catch(handleError);
      if (stream == null) {
        errorLog(`Failed to load local image: ${encodedUrl}`);
        return null;
      }
      return stream;
    } else if (scheme === "http" || scheme === "https") {
      const session = new Soup.Session();
      const message = new Soup.Message({ method: "GET", uri });
      const bytes = await session
        .send_and_read_async(message, null, null)
        .catch(handleError);
      if (bytes == null) {
        errorLog(`Failed to load image: ${url}`);
        return null;
      }
      // @ts-expect-error Types are wrong
      const resultPromise = file.replace_contents_bytes_async(
        bytes,
        null,
        false,
        Gio.FileCreateFlags.NONE,
        null
      );
      const result = await resultPromise.catch(handleError);
      if (result?.[0] === false) {
        errorLog(`Failed to cache image: ${url}`);
        return null;
      }
      const stream = await file.read_async(null, null).catch(handleError);
      if (stream == null) {
        errorLog(`Failed to load cached image: ${url}`);
        return null;
      }
      return stream;
    } else {
      errorLog(`Invalid scheme: ${scheme}`);
      return null;
    }
  }
};

/**
 * Downloads Spotify Canvas and converts to GIF
 * @param {string} trackId
 * @returns {Promise<string | null>} Path to the GIF or null
 */
export const getCanvasGif = async (trackId) => {
  if (!trackId) {
    logMsg("No trackId provided");
    return null;
  }

  const cacheDir = GLib.build_filenamev([
    GLib.get_user_cache_dir(),
    "mediacontrols@cliffniff.github.com",
    "canvas",
  ]);

  if (GLib.mkdir_with_parents(cacheDir, 0o755) !== 0) {
  }

  const gifPath = GLib.build_filenamev([cacheDir, `${trackId}.gif`]);
  const mp4Path = GLib.build_filenamev([cacheDir, `${trackId}.mp4`]);

  if (GLib.file_test(gifPath, GLib.FileTest.EXISTS)) {
    logMsg(`Found existing GIF at ${gifPath}`);
    return gifPath;
  }

  const pageUrl = `https://www.canvasdownloader.com/canvas?link=https://open.spotify.com/track/${trackId}`;
  logMsg(`Fetching page: ${pageUrl}`);

  const session = new Soup.Session();
  const pageMessage = new Soup.Message({
    method: "GET",
    uri: GLib.Uri.parse(pageUrl, GLib.UriFlags.NONE),
  });

  let mp4Url = null;

  try {
    const pageBytes = await session.send_and_read_async(
      pageMessage,
      null,
      null
    );
    if (!pageBytes || pageMessage.status_code !== 200) {
      logMsg(`Page fetch failed. Status: ${pageMessage.status_code}`);
      return null;
    }

    const htmlContent = new TextDecoder().decode(pageBytes.get_data());

    const match = htmlContent.match(
      /<source src="(https:\/\/canvaz\.scdn\.co\/[^"]+\.mp4)"/
    );

    if (match && match[1]) {
      mp4Url = match[1];
      logMsg(`Found MP4 URL: ${mp4Url}`);
    } else {
      logMsg("Could not find MP4 URL in HTML response.");
      return null;
    }
  } catch (e) {
    logMsg(`Exception fetching page: ${e}`);
    return null;
  }

  logMsg(`Downloading MP4 file...`);
  const mp4Message = new Soup.Message({
    method: "GET",
    uri: GLib.Uri.parse(mp4Url, GLib.UriFlags.NONE),
  });

  try {
    const mp4Bytes = await session.send_and_read_async(mp4Message, null, null);
    if (!mp4Bytes || mp4Message.status_code !== 200) {
      logMsg(`MP4 download failed. Status: ${mp4Message.status_code}`);
      return null;
    }

    const file = Gio.File.new_for_path(mp4Path);
    await file.replace_contents_bytes_async(
      mp4Bytes,
      null,
      false,
      Gio.FileCreateFlags.NONE,
      null
    );
    logMsg(`MP4 saved to: ${mp4Path}`);
  } catch (e) {
    logMsg(`Exception downloading MP4: ${e}`);
    return null;
  }

  logMsg(`Converting MP4 to GIF...`);
  try {
    const proc = Gio.Subprocess.new(
      [
        "ffmpeg",
        "-y",
        "-i",
        mp4Path,
        "-vf",
        "fps=15,scale=300:-1:flags=lanczos",
        gifPath,
      ],
      Gio.SubprocessFlags.NONE
    );

    await proc.wait_check_async(null);
    logMsg(`GIF conversion successful: ${gifPath}`);

    const mp4File = Gio.File.new_for_path(mp4Path);
    mp4File.delete(null);

    return gifPath;
  } catch (e) {
    logMsg(`ffmpeg conversion failed: ${e}`);
    return null;
  }
};

export const createDbusProxy = async (ifaceInfo, name, object) => {
  // @ts-expect-error Types have not been promisified yet
  const proxy = Gio.DBusProxy.new(
    Gio.DBus.session,
    Gio.DBusProxyFlags.NONE,
    ifaceInfo,
    name,
    object,
    ifaceInfo.name,
    null
  );
  return proxy;
};
