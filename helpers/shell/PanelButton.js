import GObject from "gi://GObject";
import Clutter from "gi://Clutter";
import GdkPixbuf from "gi://GdkPixbuf";
import GLib from "gi://GLib";
import Cogl from "gi://Cogl";
import Gio from "gi://Gio";
import St from "gi://St";
import System from "system";
import * as PanelMenu from "resource:///org/gnome/shell/ui/panelMenu.js";
import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";
import { gettext as _ } from "resource:///org/gnome/shell/extensions/extension.js";
import ScrollingLabel from "./ScrollingLabel.js";
import MenuSlider from "./MenuSlider.js";
import { debugLog, handleError, errorLog } from "../../utils/common.js";
import {
  getAppByIdAndEntry,
  getImage,
  getCanvasGif,
} from "../../utils/shell_only.js";
import { ControlIconOptions } from "../../types/enums/shell_only.js";
import {
  LabelTypes,
  PanelElements,
  MouseActions,
  LoopStatus,
  PlaybackStatus,
  WidgetFlags,
} from "../../types/enums/common.js";

Gio._promisify(
  GdkPixbuf.Pixbuf,
  "new_from_stream_async",
  "new_from_stream_finish"
);
Gio._promisify(Gio.File.prototype, "query_info_async", "query_info_finish");

function find_child_by_name(parent, name) {
  if (Clutter.Container === undefined) {
    const children = parent.get_children();
    for (const child of children) {
      if (child.get_name() === name) {
        return child;
      }
    }
  } else {
    return parent.find_child_by_name(name);
  }
}

class PanelButton extends PanelMenu.Button {
  constructor(playerProxy, extension) {
    super(0.5, "Media Controls", false);
    this.playerProxy = playerProxy;
    this.extension = extension;
    this.changeListenerIds = new Map();

    /**
     * @private
     * @type {number | null}
     */
    this.gifTimeoutId = null;

    /**
     * Cache for GIF frames to prevent memory leaks
     * @private
     * @type {Array<{bytes: any, width: number, height: number, rowstride: number, delay: number}>}
     */
    this.frameCache = [];
    this.isCacheComplete = false;
    this.cachePlayIndex = 0;

    this.updateWidgets(WidgetFlags.ALL);
    this.addProxyListeners();
    this.initActions();

    if (this.menu.box) {
      this.menu.box.add_style_class_name("popup-menu-container");
    }

    this.connect("destroy", this.onDestroy.bind(this));
  }

  updateProxy(playerProxy) {
    if (this.isSamePlayer(playerProxy) === false) {
      debugLog(`Updating proxy to ${playerProxy.busName}`);
      this.playerProxy = playerProxy;
      this.updateWidgets(WidgetFlags.ALL);
      this.addProxyListeners();
    }
  }

  isSamePlayer(playerProxy) {
    return this.playerProxy.busName === playerProxy.busName;
  }

  updateWidgets(flags) {
    if (this.buttonBox == null) {
      this.buttonBox = new St.BoxLayout({
        styleClass: "panel-button-box",
      });
    } else if (flags & WidgetFlags.PANEL_NO_REPLACE) {
      this.buttonBox.remove_all_children();
    }

    if (this.menuBox == null) {
      this.menuBox = new PopupMenu.PopupBaseMenuItem({
        style_class: "no-padding popup-menu-box",
        activate: false,
      });
      this.menuBox.set_vertical(true);
      this.menuBox.remove_style_class_name("popup-menu-item");
      this.menuBox.remove_all_children();
    }

    for (let i = 0; i < this.extension.elementsOrder.length; i++) {
      const element = PanelElements[this.extension.elementsOrder[i]];

      if (
        element === PanelElements.ICON &&
        (flags & WidgetFlags.PANEL_ICON || flags & WidgetFlags.PANEL_NO_REPLACE)
      ) {
        if (this.extension.showPlayerIcon) {
          this.addButtonIcon(i);
        } else if (this.buttonIcon != null) {
          this.buttonIcon.destroy();
          this.buttonIcon = null;
        }
      }

      if (
        element === PanelElements.LABEL &&
        (flags & WidgetFlags.PANEL_LABEL ||
          flags & WidgetFlags.PANEL_NO_REPLACE)
      ) {
        if (this.extension.showLabel) {
          this.addButtonLabel(i);
        } else if (this.buttonLabel != null) {
          this.buttonLabel.destroy();
          this.buttonLabel = null;
        }
      }

      if (
        element === PanelElements.CONTROLS &&
        (flags & WidgetFlags.PANEL_CONTROLS ||
          flags & WidgetFlags.PANEL_NO_REPLACE)
      ) {
        if (this.extension.showControlIcons) {
          this.addButtonControls(i, flags);
        } else if (this.buttonControls != null) {
          this.buttonControls.destroy();
          this.buttonControls = null;
        }
      }
    }

    if (flags & WidgetFlags.MENU_PLAYERS) {
      this.addMenuPlayers();
    }
    if (flags & WidgetFlags.MENU_IMAGE) {
      this.addMenuImage().catch(handleError);
    }
    if (flags & WidgetFlags.MENU_LABELS) {
      this.addMenuLabels();
    }
    if (flags & WidgetFlags.MENU_SLIDER) {
      this.addMenuSlider().catch(handleError);
    }
    if (flags & WidgetFlags.MENU_CONTROLS) {
      this.addMenuControls(flags);
    }

    if (this.buttonBox.get_parent() == null) {
      this.add_child(this.buttonBox);
    }

    if (this.menuBox.get_parent() == null) {
      this.menu.addMenuItem(this.menuBox);
    }
  }

  // ... (addMenuPlayers is unchanged) ...
  addMenuPlayers() {
    if (this.menuPlayers == null) {
      this.menuPlayers = new St.BoxLayout({
        vertical: true,
      });
    }

    if (this.menuPlayersTextBox == null) {
      this.menuPlayersTextBox = new St.BoxLayout({
        marginBottom: 3,
      });
    }

    if (this.menuPlayersTextBoxIcon == null) {
      this.menuPlayersTextBoxIcon = new St.Icon({
        styleClass: "popup-menu-icon",
        yAlign: Clutter.ActorAlign.END,
        xAlign: Clutter.ActorAlign.END,
        xExpand: true,
        yExpand: true,
      });
    }

    if (this.menuPlayersTextBoxLabel == null) {
      this.menuPlayersTextBoxLabel = new St.Label({
        styleClass: "popup-menu-player-label",
        yAlign: Clutter.ActorAlign.END,
        yExpand: true,
      });
    }

    if (this.menuPlayersTextBoxPin == null) {
      this.menuPlayersTextBoxPin = new St.Icon({
        iconName: "view-pin-symbolic",
        styleClass: "popup-menu-icon",
        yAlign: Clutter.ActorAlign.END,
        xAlign: Clutter.ActorAlign.START,
        yExpand: true,
        xExpand: true,
        reactive: true,
      });

      const tapAction = new Clutter.TapAction();

      tapAction.connect("tap", () => {
        if (this.playerProxy.isPlayerPinned()) {
          this.playerProxy.unpinPlayer();
        } else {
          this.playerProxy.pinPlayer();
        }
      });

      this.menuPlayersTextBoxPin.add_action(tapAction);
    }

    const players = this.extension.getPlayers();

    if (players.length > 1 && this.menuPlayerIcons == null) {
      this.menuPlayerIcons = new St.BoxLayout({
        styleClass: "popup-menu-player-icons",
      });
    } else if (players.length === 1 && this.menuPlayerIcons != null) {
      this.menuPlayers.remove_child(this.menuPlayerIcons);
      this.menuPlayerIcons = null;
    } else {
      this.menuPlayerIcons?.remove_all_children();
    }

    const isPinned = this.playerProxy.isPlayerPinned();
    this.menuPlayersTextBoxPin.opacity = isPinned ? 255 : 160;

    if (this.menuPlayerIcons != null) {
      this.menuPlayerIcons.opacity = isPinned ? 160 : 255;
    }

    for (let i = 0; i < players.length; i++) {
      const player = players[i];
      const app = getAppByIdAndEntry(player.identity, player.desktopEntry);
      const isSamePlayer = this.isSamePlayer(player);
      const appName =
        app?.get_name() ?? (player.identity || _("Unknown player"));
      const appIcon =
        app?.get_icon() ?? Gio.Icon.new_for_string("audio-x-generic-symbolic");

      if (isSamePlayer) {
        this.menuPlayersTextBoxLabel.text = appName;

        if (this.menuPlayersTextBoxIcon?.get_parent() != null) {
          this.menuPlayersTextBox.remove_child(this.menuPlayersTextBoxIcon);
        }

        if (this.menuPlayersTextBoxPin.get_parent() != null) {
          this.menuPlayersTextBox.remove_child(this.menuPlayersTextBoxPin);
        }

        if (players.length > 1) {
          this.menuPlayersTextBoxIcon.gicon = null;
          this.menuPlayersTextBoxLabel.xAlign = Clutter.ActorAlign.END;
          this.menuPlayersTextBoxLabel.xExpand = true;
          this.menuPlayersTextBox.insert_child_at_index(
            this.menuPlayersTextBoxPin,
            1
          );
        } else {
          this.menuPlayersTextBoxIcon.gicon = appIcon;
          this.menuPlayersTextBox.insert_child_at_index(
            this.menuPlayersTextBoxIcon,
            0
          );
          this.menuPlayersTextBoxLabel.xAlign = Clutter.ActorAlign.START;
          this.menuPlayersTextBoxLabel.xExpand = true;
        }
      }

      if (players.length > 1) {
        const icon = new St.Icon({
          styleClass: "popup-menu-icon popup-menu-player-icons-icon",
          gicon: appIcon,
          reactive: isPinned === false,
          trackHover: isPinned === false,
          xAlign: Clutter.ActorAlign.FILL,
          xExpand: true,
        });

        if (i === 0) {
          icon.add_style_class_name("popup-menu-player-icons-icon-first");
        } else if (i === players.length - 1) {
          icon.add_style_class_name("popup-menu-player-icons-icon-last");
        }

        if (isSamePlayer) {
          icon.add_style_class_name("popup-menu-player-icons-icon-active");
        } else {
          const tapAction = new Clutter.TapAction();
          tapAction.connect("tap", this.updateProxy.bind(this, player));
          icon.add_action(tapAction);
        }

        this.menuPlayerIcons.add_child(icon);
      }
    }

    if (this.menuPlayersTextBoxLabel.get_parent() == null) {
      this.menuPlayersTextBox.add_child(this.menuPlayersTextBoxLabel);
    }

    if (this.menuPlayersTextBox.get_parent() == null) {
      this.menuPlayers.add_child(this.menuPlayersTextBox);
    }

    if (this.menuPlayerIcons && this.menuPlayerIcons.get_parent() == null) {
      this.menuPlayers.add_child(this.menuPlayerIcons);
    }

    if (this.menuPlayers.get_parent() == null) {
      this.menuBox.add_child(this.menuPlayers);
    }

    debugLog("Added menu players");
  }

  async addMenuImage() {
    if (this.gifTimeoutId) {
      GLib.source_remove(this.gifTimeoutId);
      this.gifTimeoutId = null;
    }

    this.frameCache = [];
    this.isCacheComplete = false;
    this.cachePlayIndex = 0;

    System.gc();

    if (this.menuImageContainer == null) {
      this.menuImageContainer = new St.Bin({
        x_expand: false,
        y_expand: false,
        x_align: Clutter.ActorAlign.CENTER,
        style_class: "album-art-container",
      });
    }

    if (this.menuImage == null) {
      this.menuImage = new St.Icon({
        xExpand: false,
        yExpand: false,
        xAlign: Clutter.ActorAlign.CENTER,
        yAlign: Clutter.ActorAlign.CENTER,
      });
      this.menuImageContainer.set_child(this.menuImage);
    }

    let isCanvasActive = false;

    // CANVAS LOGIC
    if (this.playerProxy.identity === "Spotify") {
      let trackId = this.playerProxy.metadata["mpris:trackid"];
      if (trackId) {
        if (trackId.includes("spotify:track:")) {
          trackId = trackId.replace("spotify:track:", "");
        } else if (trackId.includes("/com/spotify/track/")) {
          trackId = trackId.replace("/com/spotify/track/", "");
        }
      }

      if (trackId) {
        const gifPath = await getCanvasGif(trackId);
        if (gifPath) {
          if (this.menuImageContainer.get_parent() == null) {
            this.menuBox.insert_child_above(
              this.menuImageContainer,
              this.menuPlayers
            );
          }

          this.playGif(gifPath);
          isCanvasActive = true;
        }
      }
    }

    if (!isCanvasActive) {
      this.menuBox.content = null;
      this.menuBox.width = -1;
      this.menuBox.height = -1;
    }

    // STATIC ART LOGIC
    if (this.menuImageContainer.get_parent() == null) {
      this.menuBox.insert_child_above(
        this.menuImageContainer,
        this.menuPlayers
      );
    }
    this.menuImageContainer.opacity = 255;
    this.menuImageContainer.style = null;

    let artSet = false;
    let stream = await getImage(this.playerProxy.metadata["mpris:artUrl"]);

    if (stream == null && this.playerProxy.metadata["xesam:url"] != null) {
      const trackUri = GLib.uri_parse(
        this.playerProxy.metadata["xesam:url"],
        GLib.UriFlags.NONE
      );

      if (trackUri != null && trackUri.get_scheme() === "file") {
        const file = Gio.File.new_for_uri(trackUri.to_string());
        const info = await file
          .query_info_async(
            Gio.FILE_ATTRIBUTE_THUMBNAIL_PATH,
            Gio.FileQueryInfoFlags.NONE,
            null,
            null
          )
          .catch(handleError);

        if (info != null) {
          const path = info.get_attribute_byte_string(
            Gio.FILE_ATTRIBUTE_THUMBNAIL_PATH
          );

          if (path == null) {
            this.menuImage.gicon = info.get_icon();
          } else {
            const thumb = Gio.File.new_for_path(path);
            stream = await getImage(thumb.get_uri());
          }
        }
      }
    }

    const width =
      this.extension.labelWidth > 0
        ? this.getMenuItemWidth()
        : this.menuLabels.width;

    if (stream != null) {
      const pixbufPromise = GdkPixbuf.Pixbuf.new_from_stream_async(
        stream,
        null
      );
      const pixbuf = await pixbufPromise.catch(handleError);

      if (pixbuf != null) {
        const aspectRatio = pixbuf.width / pixbuf.height;
        const height = width / aspectRatio;
        const format = pixbuf.hasAlpha
          ? Cogl.PixelFormat.RGBA_8888
          : Cogl.PixelFormat.RGB_888;
        const image = St.ImageContent.new_with_preferred_size(width, height);
        image.set_bytes(
          pixbuf.pixelBytes,
          format,
          pixbuf.width,
          pixbuf.height,
          pixbuf.rowstride
        );
        this.menuImage.iconSize = -1;
        this.menuImage.gicon = null;
        this.menuImage.width = width;
        this.menuImage.height = height;
        this.menuImage.content = image;
        artSet = true;

        try {
          const pixels = pixbuf.get_pixels();
          let r = 0,
            g = 0,
            b = 0,
            count = 0;
          const n_channels = pixbuf.get_n_channels();
          const step = n_channels * 100;

          for (let i = 0; i < pixels.length; i += step) {
            r += pixels[i];
            g += pixels[i + 1];
            b += pixels[i + 2];
            count++;
          }

          if (count > 0) {
            r = Math.floor(r / count);
            g = Math.floor(g / count);
            b = Math.floor(b / count);

            this.menuImageContainer.style = `
                    box-shadow: 0px 0px 25px 6px rgba(${r}, ${g}, ${b}, 0.6);
                    margin: 20px;
                `;
          }
        } catch (e) {
          debugLog("Failed to calculate ambient color: " + e);
          this.menuImageContainer.style = null;
        }
      }
    }

    if (artSet === false) {
      this.menuImage.content = null;
      this.menuImage.gicon = Gio.ThemedIcon.new("audio-x-generic-symbolic");
      this.menuImage.width = width;
      this.menuImage.height = width;
      this.menuImage.iconSize = width;
      this.menuImageContainer.style = null;
    }

    debugLog("Added menu image");
  }

  playGif(path) {
    debugLog(`[MediaControls] Starting GIF animation for: ${path}`);
    try {
      const animation = GdkPixbuf.PixbufAnimation.new_from_file(path);
      const iter = animation.get_iter(null);

      const width =
        this.extension.labelWidth > 0 ? this.getMenuItemWidth() : 300;

      // reset cache
      this.frameCache = [];
      this.isCacheComplete = false;
      this.cachePlayIndex = 0;

      // to prevent memory leaks
      const MAX_CACHE_FRAMES = 100;

      const updateFrame = () => {
        if (!this.menuBox || !this.menuBox.get_parent()) {
          return GLib.SOURCE_REMOVE;
        }

        let delayTime = 100;
        let bytes, rowstride, format, imgWidth, imgHeight;

        if (this.isCacheComplete && this.frameCache.length > 0) {
          const frame = this.frameCache[this.cachePlayIndex];
          bytes = frame.bytes;
          rowstride = frame.rowstride;
          format = frame.format;
          imgWidth = frame.width;
          imgHeight = frame.height;
          delayTime = frame.delay;

          this.cachePlayIndex =
            (this.cachePlayIndex + 1) % this.frameCache.length;
        } else {
          const pixbuf = iter.get_pixbuf();
          delayTime = iter.get_delay_time();
          if (delayTime <= 0) delayTime = 100;

          const dim = Math.min(pixbuf.width, pixbuf.height);
          const offsetX = Math.floor((pixbuf.width - dim) / 2);
          const offsetY = Math.floor((pixbuf.height - dim) / 2);
          const croppedPixbuf = pixbuf.new_subpixbuf(
            offsetX,
            offsetY,
            dim,
            dim
          );

          format = croppedPixbuf.hasAlpha
            ? Cogl.PixelFormat.RGBA_8888
            : Cogl.PixelFormat.RGB_888;
          bytes = croppedPixbuf.pixelBytes;
          rowstride = croppedPixbuf.rowstride;
          imgWidth = croppedPixbuf.width;
          imgHeight = croppedPixbuf.height;

          this.frameCache.push({
            bytes: bytes,
            width: imgWidth,
            height: imgHeight,
            rowstride: rowstride,
            delay: delayTime,
            format: format,
          });

          iter.advance(null);

          // Check if we should stop caching (Limit reached or potential loop)
          // Note: Detecting exact loop point in generic iterator is hard,
          // so we use a safe limit for "Canvas" style clips.
          if (this.frameCache.length >= MAX_CACHE_FRAMES) {
            this.isCacheComplete = true;
            debugLog("GIF Cache Complete. Switching to memory playback.");
          }
        }

        let imageContent = this.menuBox.content;

        if (!imageContent || !(imageContent instanceof St.ImageContent)) {
          imageContent = St.ImageContent.new_with_preferred_size(width, width);
          this.menuBox.content = imageContent;
        }

        try {
          imageContent.set_bytes(bytes, format, imgWidth, imgHeight, rowstride);
        } catch (e) {}

        if (this.menuImage) {
          this.menuImage.width = width;
          this.menuImage.height = width;
        }

        this.gifTimeoutId = GLib.timeout_add(
          GLib.PRIORITY_DEFAULT,
          delayTime,
          updateFrame
        );
        return GLib.SOURCE_REMOVE;
      };

      updateFrame();
    } catch (e) {
      errorLog(`Error playing GIF: ${e}`);
    }
  }

  addMenuLabels() {
    if (this.menuLabels == null) {
      this.menuLabels = new St.BoxLayout({
        vertical: true,
      });
    } else {
      this.menuLabels.destroy_all_children();
    }

    const width = this.extension.labelWidth > 0 ? this.getMenuItemWidth() : 0;

    const shadowStyle = "text-shadow: 0px 1px 3px rgba(0, 0, 0, 0.8);";

    this.menuLabelTitle = new ScrollingLabel({
      text: this.playerProxy.metadata["xesam:title"],
      isScrolling: this.extension.scrollLabels,
      initPaused: this.playerProxy.playbackStatus !== PlaybackStatus.PLAYING,
      width,
    });
    this.menuLabelTitle.label.style = shadowStyle;

    const artistText =
      this.playerProxy.metadata["xesam:artist"]?.join(", ") ||
      _("Unknown artist");
    const albumText = this.playerProxy.metadata["xesam:album"] || "";

    this.menuLabelSubtitle = new ScrollingLabel({
      text: albumText === "" ? artistText : `${artistText} / ${albumText}`,
      isScrolling: this.extension.scrollLabels,
      initPaused: this.playerProxy.playbackStatus !== PlaybackStatus.PLAYING,
      direction: Clutter.TimelineDirection.BACKWARD,
      width,
    });
    this.menuLabelSubtitle.label.style = shadowStyle;

    this.menuLabelTitle.label.add_style_class_name("popup-menu-label-title");
    this.menuLabelTitle.box.xAlign = Clutter.ActorAlign.CENTER;
    this.menuLabelSubtitle.box.xAlign = Clutter.ActorAlign.CENTER;
    this.menuLabels.add_child(this.menuLabelTitle);
    this.menuLabels.add_child(this.menuLabelSubtitle);

    if (this.menuLabels.get_parent() == null) {
      this.menuBox.add_child(this.menuLabels);
    }

    debugLog("Added menu labels");
  }

  async addMenuSlider() {
    const position = await this.playerProxy.position.catch(handleError);
    const length = this.playerProxy.metadata["mpris:length"];
    const rate = this.playerProxy.rate;

    if (this.menuSlider == null) {
      this.menuSlider = new MenuSlider();

      this.menuSlider.connect("seeked", (_, position) => {
        this.playerProxy.setPosition(
          this.playerProxy.metadata["mpris:trackid"],
          position
        );
      });
    }

    if (position != null && length != null && length > 0) {
      this.menuSlider.setDisabled(false);
      this.menuSlider.updateSlider(position, length, rate);

      if (this.playerProxy.playbackStatus === PlaybackStatus.PLAYING) {
        this.menuSlider.resumeTransition();
      } else {
        this.menuSlider.pauseTransition();
      }
    } else {
      this.menuSlider.setDisabled(true);
    }

    if (this.menuSlider.get_parent() == null) {
      this.menuBox.insert_child_above(this.menuSlider, this.menuLabels);
    }

    debugLog("Added menu slider");
  }

  addMenuControls(flags) {
    if (this.menuControls == null) {
      this.menuControls = new St.BoxLayout();
    }

    if (flags & WidgetFlags.MENU_CONTROLS_LOOP) {
      this.addMenuControlIcon(
        this.playerProxy.loopStatus === LoopStatus.NONE
          ? ControlIconOptions.LOOP_NONE
          : this.playerProxy.loopStatus === LoopStatus.TRACK
          ? ControlIconOptions.LOOP_TRACK
          : ControlIconOptions.LOOP_PLAYLIST,
        this.playerProxy.loopStatus != null,
        this.playerProxy.toggleLoop.bind(this.playerProxy)
      );
    }

    if (flags & WidgetFlags.MENU_CONTROLS_PREV) {
      this.addMenuControlIcon(
        ControlIconOptions.PREVIOUS,
        this.playerProxy.canGoPrevious && this.playerProxy.canControl,
        this.playerProxy.previous.bind(this.playerProxy)
      );
    }

    if (flags & WidgetFlags.MENU_CONTROLS_PLAYPAUSE) {
      if (this.playerProxy.playbackStatus !== PlaybackStatus.PLAYING) {
        this.addMenuControlIcon(
          ControlIconOptions.PLAY,
          this.playerProxy.canPlay && this.playerProxy.canControl,
          this.playerProxy.play.bind(this.playerProxy)
        );
      } else {
        this.addMenuControlIcon(
          ControlIconOptions.PAUSE,
          this.playerProxy.canPause && this.playerProxy.canControl,
          this.playerProxy.pause.bind(this.playerProxy)
        );
      }
    }

    if (flags & WidgetFlags.MENU_CONTROLS_NEXT) {
      this.addMenuControlIcon(
        ControlIconOptions.NEXT,
        this.playerProxy.canGoNext && this.playerProxy.canControl,
        this.playerProxy.next.bind(this.playerProxy)
      );
    }

    if (flags & WidgetFlags.MENU_CONTROLS_SHUFFLE) {
      this.addMenuControlIcon(
        this.playerProxy.shuffle
          ? ControlIconOptions.SHUFFLE_OFF
          : ControlIconOptions.SHUFFLE_ON,
        this.playerProxy.shuffle != null,
        this.playerProxy.toggleShuffle.bind(this.playerProxy)
      );
    }

    if (this.menuControls.get_parent() == null) {
      this.menuBox.add_child(this.menuControls);
    }

    debugLog("Added menu controls");
  }

  addMenuControlIcon(options, reactive, onClick) {
    const icon = new St.Icon({
      name: options.name,
      iconName: options.iconName,
      styleClass: "popup-menu-icon popup-menu-control-icon",
      trackHover: reactive,
      opacity: reactive ? 255 : 160,
      reactive,
      ...options.menuProps.options,
      style: "text-shadow: 0px 1px 3px rgba(0, 0, 0, 0.8);", // Shadow for buttons
    });
    const tapAction = new Clutter.TapAction();
    tapAction.connect("tap", onClick);
    icon.add_action(tapAction);
    const oldIcon = find_child_by_name(this.menuControls, options.name);

    if (oldIcon?.get_parent() === this.menuControls) {
      this.menuControls.replace_child(oldIcon, icon);
      oldIcon.destroy();
    } else {
      this.menuControls.insert_child_at_index(icon, options.menuProps.index);
    }
  }

  addButtonIcon(index) {
    const app = getAppByIdAndEntry(
      this.playerProxy.identity,
      this.playerProxy.desktopEntry
    );
    const appIcon =
      app?.get_icon() ?? Gio.Icon.new_for_string("audio-x-generic-symbolic");
    const coloredClass = this.extension.coloredPlayerIcon
      ? "colored-icon"
      : "symbolic-icon";
    const icon = new St.Icon({
      gicon: appIcon,
      styleClass: `system-status-icon no-margin ${coloredClass}`,
      icon_size: 22,
    });

    if (this.buttonIcon?.get_parent() === this.buttonBox) {
      const oldIcon = this.buttonIcon;
      this.buttonBox.replace_child(oldIcon, icon);
      oldIcon.destroy();
    } else {
      this.buttonBox.insert_child_at_index(icon, index);
    }

    this.buttonIcon = icon;
    debugLog("Added icon");
  }

  addButtonLabel(index) {
    const label = new ScrollingLabel({
      text: this.getButtonLabelText(),
      width: this.extension.labelWidth,
      isFixedWidth: this.extension.isFixedLabelWidth,
      isScrolling: this.extension.scrollLabels,
      initPaused: this.playerProxy.playbackStatus !== PlaybackStatus.PLAYING,
    });

    if (this.buttonLabel?.get_parent() === this.buttonBox) {
      const oldLabel = this.buttonLabel;
      this.buttonBox.replace_child(oldLabel, label);
      oldLabel.destroy();
    } else {
      this.buttonBox.insert_child_at_index(label, index);
    }

    this.buttonLabel = label;
    debugLog("Added label");
  }

  addButtonControls(index, flags) {
    if (this.buttonControls == null) {
      this.buttonControls = new St.BoxLayout({
        name: "controls-box",
        styleClass: "panel-controls-box",
      });
    }

    if (flags & WidgetFlags.PANEL_CONTROLS_SEEK_BACKWARD) {
      if (this.extension.showControlIconsSeekBackward) {
        this.addButtonControlIcon(
          ControlIconOptions.SEEK_BACKWARD,
          this.playerProxy.seek.bind(this.playerProxy, -5000000),
          this.playerProxy.canSeek && this.playerProxy.canControl
        );
      } else {
        this.removeButtonControlIcon(ControlIconOptions.SEEK_BACKWARD);
      }
    }

    if (flags & WidgetFlags.PANEL_CONTROLS_PREVIOUS) {
      if (this.extension.showControlIconsPrevious) {
        this.addButtonControlIcon(
          ControlIconOptions.PREVIOUS,
          this.playerProxy.previous.bind(this.playerProxy),
          this.playerProxy.canGoPrevious && this.playerProxy.canControl
        );
      } else {
        this.removeButtonControlIcon(ControlIconOptions.PREVIOUS);
      }
    }

    if (flags & WidgetFlags.PANEL_CONTROLS_PLAYPAUSE) {
      if (this.extension.showControlIconsPlay) {
        if (this.playerProxy.playbackStatus !== PlaybackStatus.PLAYING) {
          this.addButtonControlIcon(
            ControlIconOptions.PLAY,
            this.playerProxy.play.bind(this.playerProxy),
            this.playerProxy.canPlay && this.playerProxy.canControl
          );
        } else {
          this.addButtonControlIcon(
            ControlIconOptions.PAUSE,
            this.playerProxy.pause.bind(this.playerProxy),
            this.playerProxy.canPause && this.playerProxy.canControl
          );
        }
      } else {
        this.removeButtonControlIcon(ControlIconOptions.PLAY);
      }
    }

    if (flags & WidgetFlags.PANEL_CONTROLS_NEXT) {
      if (this.extension.showControlIconsNext) {
        this.addButtonControlIcon(
          ControlIconOptions.NEXT,
          this.playerProxy.next.bind(this.playerProxy),
          this.playerProxy.canGoNext && this.playerProxy.canControl
        );
      } else {
        this.removeButtonControlIcon(ControlIconOptions.NEXT);
      }
    }

    if (flags & WidgetFlags.PANEL_CONTROLS_SEEK_FORWARD) {
      if (this.extension.showControlIconsSeekForward) {
        this.addButtonControlIcon(
          ControlIconOptions.SEEK_FORWARD,
          this.playerProxy.seek.bind(this.playerProxy, 5000000),
          this.playerProxy.canSeek && this.playerProxy.canControl
        );
      } else {
        this.removeButtonControlIcon(ControlIconOptions.SEEK_FORWARD);
      }
    }

    if (this.buttonControls.get_parent() == null) {
      this.buttonBox.insert_child_at_index(this.buttonControls, index);
    }

    debugLog("Added controls");
  }

  addButtonControlIcon(options, onClick, reactive) {
    const icon = new St.Icon({
      name: options.name,
      iconName: options.iconName,
      styleClass: "system-status-icon no-margin",
      opacity: reactive ? 255 : 160,
      reactive,
    });
    const tapAction = new Clutter.TapAction();
    tapAction.connect("tap", onClick);
    icon.add_action(tapAction);
    const oldIcon = find_child_by_name(this.buttonControls, options.name);

    if (oldIcon != null) {
      this.buttonControls.replace_child(oldIcon, icon);
      oldIcon.destroy();
    } else {
      this.buttonControls.insert_child_at_index(icon, options.panelProps.index);
    }
  }

  removeButtonControlIcon(options) {
    const icon = find_child_by_name(this.buttonControls, options.name);

    if (icon != null) {
      this.buttonControls.remove_child(icon);
      icon.destroy();
    }
  }

  getButtonLabelText() {
    const labelTextElements = [];

    for (const labelElement of this.extension.labelsOrder) {
      if (LabelTypes[labelElement] === LabelTypes.TITLE) {
        labelTextElements.push(this.playerProxy.metadata["xesam:title"]);
      } else if (LabelTypes[labelElement] === LabelTypes.ARTIST) {
        labelTextElements.push(
          this.playerProxy.metadata["xesam:artist"]?.join(", ") ||
            _("Unknown artist")
        );
      } else if (LabelTypes[labelElement] === LabelTypes.ALBUM) {
        labelTextElements.push(
          this.playerProxy.metadata["xesam:album"] || _("Unknown album")
        );
      } else if (LabelTypes[labelElement] === LabelTypes.DISC_NUMBER) {
        labelTextElements.push(this.playerProxy.metadata["xesam:discNumber"]);
      } else if (LabelTypes[labelElement] === LabelTypes.TRACK_NUMBER) {
        labelTextElements.push(this.playerProxy.metadata["xesam:trackNumber"]);
      } else {
        labelTextElements.push(labelElement);
      }
    }

    return labelTextElements.join(" ");
  }

  getMenuItemWidth() {
    const menuContainer = this.menu.box.get_parent().get_parent();
    const minWidth = menuContainer.get_theme_node().get_min_width() - 24;
    return Math.max(minWidth, this.extension.labelWidth);
  }

  addProxyListeners() {
    this.removeProxyListeners();

    this.addProxyListener("Metadata", () => {
      this.updateWidgets(
        WidgetFlags.PANEL_LABEL |
          WidgetFlags.MENU_IMAGE |
          WidgetFlags.MENU_LABELS |
          WidgetFlags.MENU_SLIDER
      );
    });

    this.addProxyListener("PlaybackStatus", () => {
      this.updateWidgets(
        WidgetFlags.PANEL_CONTROLS_PLAYPAUSE |
          WidgetFlags.MENU_CONTROLS_PLAYPAUSE
      );

      if (this.playerProxy.playbackStatus !== PlaybackStatus.PLAYING) {
        this.buttonLabel?.pauseScrolling();
        this.menuLabelTitle.pauseScrolling();
        this.menuLabelSubtitle.pauseScrolling();
        this.menuSlider.pauseTransition();
      } else {
        this.buttonLabel?.resumeScrolling();
        this.menuLabelTitle.resumeScrolling();
        this.menuLabelSubtitle.resumeScrolling();
        this.menuSlider.resumeTransition();
      }
    });

    this.addProxyListener("CanPlay", () => {
      this.updateWidgets(
        WidgetFlags.PANEL_CONTROLS_PLAYPAUSE |
          WidgetFlags.MENU_CONTROLS_PLAYPAUSE
      );
    });

    this.addProxyListener("CanPause", () => {
      this.updateWidgets(
        WidgetFlags.PANEL_CONTROLS_PLAYPAUSE |
          WidgetFlags.MENU_CONTROLS_PLAYPAUSE
      );
    });

    this.addProxyListener("CanSeek", () => {
      this.updateWidgets(
        WidgetFlags.PANEL_CONTROLS_SEEK_FORWARD |
          WidgetFlags.PANEL_CONTROLS_SEEK_BACKWARD
      );
    });

    this.addProxyListener("CanGoNext", () => {
      this.updateWidgets(
        WidgetFlags.PANEL_CONTROLS_NEXT | WidgetFlags.MENU_CONTROLS_NEXT
      );
    });

    this.addProxyListener("CanGoPrevious", () => {
      this.updateWidgets(
        WidgetFlags.PANEL_CONTROLS_PREVIOUS | WidgetFlags.MENU_CONTROLS_PREV
      );
    });

    this.addProxyListener("CanControl", () => {
      this.updateWidgets(
        WidgetFlags.PANEL_CONTROLS | WidgetFlags.MENU_CONTROLS
      );
    });

    this.addProxyListener("Shuffle", () => {
      this.updateWidgets(WidgetFlags.MENU_CONTROLS_SHUFFLE);
    });

    this.addProxyListener("LoopStatus", () => {
      this.updateWidgets(WidgetFlags.MENU_CONTROLS_LOOP);
    });

    this.addProxyListener("IsPinned", () => {
      this.updateWidgets(WidgetFlags.MENU_PLAYERS);
    });

    this.addProxyListener("Rate", () => {
      this.menuSlider.setRate(this.playerProxy.rate);
    });

    this.playerProxy.onSeeked((position) => {
      this.menuSlider.setPosition(position);
    });
  }

  removeProxyListeners() {
    for (const [property, id] of this.changeListenerIds.entries()) {
      this.playerProxy.removeListener(property, id);
    }
  }

  addProxyListener(property, callback) {
    const safeCallback = () => {
      if (this.playerProxy != null) {
        callback();
      }
    };

    const id = this.playerProxy.onChanged(property, safeCallback);
    this.changeListenerIds.set(property, id);
  }

  initActions() {
    const tapAction = new Clutter.TapAction();
    const swipeAction = new Clutter.SwipeAction();

    tapAction.connect("tap", () => {
      const device = tapAction.get_device(tapAction.nTouchPoints - 1);
      const event = tapAction.get_last_event(tapAction.nTouchPoints - 1);
      const button = event.get_button();

      if (this.doubleTapSourceId != null) {
        GLib.source_remove(this.doubleTapSourceId);
        this.doubleTapSourceId = null;
        this.doMouseAction(this.extension.mouseActionDouble);
        return;
      }

      this.doubleTapSourceId = GLib.timeout_add(
        GLib.PRIORITY_DEFAULT,
        250,
        () => {
          this.doubleTapSourceId = null;

          if (device.deviceType !== Clutter.InputDeviceType.POINTER_DEVICE) {
            this.doMouseAction(this.extension.mouseActionLeft);
            return GLib.SOURCE_REMOVE;
          }

          if (button === Clutter.BUTTON_PRIMARY) {
            this.doMouseAction(this.extension.mouseActionLeft);
          }

          if (button === Clutter.BUTTON_MIDDLE) {
            this.doMouseAction(this.extension.mouseActionMiddle);
          }

          if (button === Clutter.BUTTON_SECONDARY) {
            this.doMouseAction(this.extension.mouseActionRight);
          }

          return GLib.SOURCE_REMOVE;
        }
      );
    });

    swipeAction.connect("swipe", (_, __, direction) => {
      if (direction === Clutter.SwipeDirection.RIGHT) {
        this.doMouseAction(this.extension.mouseActionScrollUp);
      }

      if (direction === Clutter.SwipeDirection.LEFT) {
        this.doMouseAction(this.extension.mouseActionScrollDown);
      }
    });

    this.connect("scroll-event", (_, event) => {
      const direction = event.get_scroll_direction();

      if (direction === Clutter.ScrollDirection.UP) {
        this.doMouseAction(this.extension.mouseActionScrollUp);
      }

      if (direction === Clutter.ScrollDirection.DOWN) {
        this.doMouseAction(this.extension.mouseActionScrollDown);
      }
    });

    // Tap action is added last to prevent it from blocking button press events
    this.add_action(swipeAction);
    this.add_action(tapAction);
  }

  doMouseAction(action) {
    switch (action) {
      case MouseActions.PLAY_PAUSE: {
        this.playerProxy.playPause();
        break;
      }

      case MouseActions.PLAY: {
        this.playerProxy.play();
        break;
      }

      case MouseActions.PAUSE: {
        this.playerProxy.pause();
        break;
      }

      case MouseActions.NEXT_TRACK: {
        this.playerProxy.next();
        break;
      }

      case MouseActions.PREVIOUS_TRACK: {
        this.playerProxy.previous();
        break;
      }

      case MouseActions.VOLUME_UP: {
        this.playerProxy.volume = Math.min(this.playerProxy.volume + 0.05, 1);
        break;
      }

      case MouseActions.VOLUME_DOWN: {
        this.playerProxy.volume = Math.max(this.playerProxy.volume - 0.05, 0);
        break;
      }

      case MouseActions.TOGGLE_LOOP: {
        this.playerProxy.toggleLoop();
        break;
      }

      case MouseActions.TOGGLE_SHUFFLE: {
        this.playerProxy.toggleShuffle();
        break;
      }

      case MouseActions.SHOW_POPUP_MENU: {
        this.menu.toggle();
        break;
      }

      case MouseActions.RAISE_PLAYER: {
        this.playerProxy.raise();
        break;
      }

      case MouseActions.QUIT_PLAYER: {
        this.playerProxy.quit();
        break;
      }

      case MouseActions.OPEN_PREFERENCES: {
        this.extension.openPreferences();
        break;
      }

      default:
        break;
    }
  }

  onDestroy() {
    this.removeProxyListeners();
    this.playerProxy = null;
    this.buttonIcon?.destroy();
    this.buttonLabel?.destroy();
    this.buttonControls?.destroy();
    this.buttonBox?.destroy();
    this.buttonIcon = null;
    this.buttonLabel = null;
    this.buttonControls = null;
    this.buttonBox = null;
    this.menuBox = null;
    this.menuPlayers = null;
    this.menuImage = null;
    this.menuImageContainer = null;
    this.menuLabels = null;
    this.menuSlider = null;
    this.menuControls = null;
    this.menuPlayersTextBox = null;
    this.menuPlayersTextBoxIcon = null;
    this.menuPlayersTextBoxLabel = null;
    this.menuPlayersTextBoxPin = null;
    this.menuPlayerIcons = null;
    this.menuLabelTitle = null;
    this.menuLabelSubtitle = null;

    this.frameCache = [];
    System.gc();

    if (this.gifTimeoutId) {
      GLib.source_remove(this.gifTimeoutId);
      this.gifTimeoutId = null;
    }

    if (this.doubleTapSourceId != null) {
      GLib.source_remove(this.doubleTapSourceId);
      this.doubleTapSourceId = null;
    }
  }
}
const GPanelButton = GObject.registerClass(
  {
    GTypeName: "PanelButton",
    Properties: {},
  },
  PanelButton
);
export default GPanelButton;
