import { existsSync } from 'node:fs';

const HOMEKIT_WRITE_TIMEOUT_MS = 2000;

export class SleepysElitePlatformAccessory {
  constructor(platform, accessory) {
    this.platform = platform;
    this.api = platform.api;
    this.log = platform.log;
    this.config = platform.config;
    this.accessory = accessory;

    this.Service = this.api.hap.Service;
    this.Characteristic = this.api.hap.Characteristic;

    this.deviceNamePrefix =
      this.config.deviceNamePrefix ||
      this.accessory.context.deviceNamePrefix ||
      'Star25';

    this.values = {
      head: 0,
      feet: 0,
      lumbar: 0,
      led: 0,
    };

    this.lightOn = false;
    this.requestedLightPower = null;
    this.lightPowerRequestId = 0;
    const storedLightBrightness = Number(
      this.accessory.context.lastLightBrightness,
    );
    this.lastLightBrightness = Number.isFinite(storedLightBrightness) &&
      storedLightBrightness > 0
      ? Math.max(1, Math.min(100, Math.round(storedLightBrightness)))
      : 100;
    this.color = {
      hue: 0,
      saturation: 0,
    };
    this.services = {};
    this.motorDebounceMs = 700;
    this.lightDebounceMs = 700;
    this.lightUpdateTimer = null;
    this.pendingLightUpdate = null;
    this.lightUpdateInFlight = 0;
    this.lightOffPromise = null;
    this.shuttingDown = false;
    this.debounceTimers = {};
    this.pendingValues = {};
    this.lastSent = {};
    this.lastSentAt = {};
    this.duplicateWindowMs = 2000;

    this.configureAccessoryInformation();
    this.createZone('Head', 'head');
    this.createZone('Feet', 'feet');
    this.createZone('Lumbar', 'lumbar');
    this.createZone('Light', 'led');

    this.bed = null;
    this.initializeBluetooth();
  }

  async initializeBluetooth() {
    // Verification/test environments may not expose the host BlueZ system bus.
    // The plugin must still load cleanly when Bluetooth is unavailable.
    if (!existsSync('/run/dbus/system_bus_socket')) {
      this.log.debug(
        'BlueZ system D-Bus is unavailable; Bluetooth connection will not be started.',
      );
      return;
    }

    try {
      const { SleepysBedController } = await import('./bedController.js');

      this.bed = new SleepysBedController(
        this.bluetoothLogger(),
        this.controllerOptions(),
      );

      await this.bed.start();
    } catch (error) {
      this.log.warn(`Bluetooth is unavailable: ${error.message}`);
    }
  }

  controllerOptions() {
    return {
      deviceNamePrefix: this.deviceNamePrefix,
      onPosition: (position) => this.updatePosition(position),
      onLightState: (on) => this.updateLightState(on),
      onColorState: (rgb) => this.updateColorState(rgb),
    };
  }

  bluetoothLogger() {
    return {
      debug: (...messages) => {
        if (this.config?.debugBluetooth) {
          this.log.info('[Bluetooth debug]', ...messages);
        } else {
          this.log.debug(...messages);
        }
      },
      info: (...messages) => this.log.info(...messages),
      warn: (...messages) => this.log.warn(...messages),
    };
  }

  configureAccessoryInformation() {
    const info = this.accessory.getService(this.Service.AccessoryInformation);

    info
      .setCharacteristic(this.Characteristic.Manufacturer, "Sleepy's")
      .setCharacteristic(this.Characteristic.Model, 'Elite / BOX25')
      .setCharacteristic(
        this.Characteristic.SerialNumber,
        this.deviceNamePrefix,
      );
  }

  createZone(name, zone) {
    let service = this.accessory.getServiceById(
      this.Service.Lightbulb,
      zone,
    );

    if (!service) {
      service = this.accessory.addService(
        this.Service.Lightbulb,
        name,
        zone,
      );
    }

    service.setCharacteristic(this.Characteristic.Name, name);

    if (this.Characteristic.ConfiguredName) {
      service.setCharacteristic(
        this.Characteristic.ConfiguredName,
        name,
      );
    }

    this.services[zone] = service;

    if (zone === 'led') {
      service
        .getCharacteristic(this.Characteristic.Hue)
        .onGet(() => this.color.hue)
        .onSet(async (value) => {
          this.color.hue = Math.max(
            0,
            Math.min(360, Number(value)),
          );
          this.requestLightColor({ hue: this.color.hue });
        });

      service
        .getCharacteristic(this.Characteristic.Saturation)
        .onGet(() => this.color.saturation)
        .onSet(async (value) => {
          this.color.saturation = Math.max(
            0,
            Math.min(100, Number(value)),
          );
          this.requestLightColor({ saturation: this.color.saturation });
        });
    }

    service
      .getCharacteristic(this.Characteristic.On)
      .onGet(() => {
        if (zone === 'led') return this.lightOn;
        return this.values[zone] > 0;
      })
      .onSet(async (value) => {
        const on = Boolean(value);

        if (zone === 'led') {
          if (on) this.queueLightUpdate({ turnOn: true });
          else await this.waitForHomeKitWrite(this.requestLightOff());
          return;
        }

        if (!on) {
          this.cancelDebounce(zone);
          await this.waitForHomeKitWrite(this.sendSet(zone, 0, {
            expiresAt: Date.now() + HOMEKIT_WRITE_TIMEOUT_MS,
            waitForTransmission: true,
          }));
          this.values[zone] = 0;
        }
      });

    service
      .getCharacteristic(this.Characteristic.Brightness)
      .onGet(() => this.values[zone])
      .onSet(async (value) => {
        const requested = Math.max(
          0,
          Math.min(100, Math.round(Number(value))),
        );

        const position = zone === 'led'
          ? this.snapLightBrightness(requested)
          : requested;

        if (zone === 'led') {
          if (position > 0) {
            this.rememberLightBrightness(position);
          } else {
            this.rememberLightBrightness(this.values.led);
          }

          if (position > 0) this.values.led = position;

          // Report the actual BOX25 brightness step back to HomeKit so
          // the slider settles on 17/33/50/67/83/100 instead of showing
          // precision the hardware does not support.
          if (position !== requested) {
            this.services.led
              .getCharacteristic(this.Characteristic.Brightness)
              .updateValue(position);
          }

          if (position === 0) await this.waitForHomeKitWrite(this.requestLightOff());
          else this.queueLightUpdate({ brightness: position });
        } else {
          this.values[zone] = position;
          this.scheduleSet(zone, position, this.motorDebounceMs);
        }
      });
  }

  rememberLightBrightness(value) {
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) return;

    const brightness = Math.max(
      0,
      Math.min(100, Math.round(numericValue)),
    );

    if (brightness <= 0) return;

    this.lastLightBrightness = brightness;
    this.accessory.context.lastLightBrightness = brightness;
  }

  snapLightBrightness(value) {
    const requested = Math.max(
      0,
      Math.min(100, Math.round(Number(value))),
    );

    if (requested === 0) {
      return 0;
    }

    const level = Math.max(
      1,
      Math.min(6, Math.round(requested * 6 / 100)),
    );

    return Math.round(level * 100 / 6);
  }

  requestLightColor(color) {
    // Direct RGB also illuminates the LEDs. Keep color edits local while off.
    if (!(this.requestedLightPower ?? this.lightOn)) {
      this.log.debug('Stored light color while light is off.');
      return;
    }
    this.queueLightUpdate(color);
  }

  cancelLightUpdate() {
    if (this.lightUpdateTimer) clearTimeout(this.lightUpdateTimer);
    this.lightUpdateTimer = null;
    this.pendingLightUpdate = null;
  }

  queueLightUpdate(changes) {
    if (this.shuttingDown) return;
    const wasOn = this.requestedLightPower ?? this.lightOn;
    const target = this.pendingLightUpdate || {
      brightness: this.lastLightBrightness,
      hue: this.color.hue,
      saturation: this.color.saturation,
      turnOn: false,
      colorChanged: false,
      brightnessChanged: false,
    };
    target.turnOn ||= Boolean(changes.turnOn) || !wasOn;
    if (changes.brightness !== undefined) {
      target.brightness = changes.brightness;
      target.brightnessChanged = true;
    }
    for (const key of ['hue', 'saturation']) {
      if (changes[key] !== undefined) {
        target[key] = changes[key];
        target.colorChanged = true;
      }
    }
    target.requestId = ++this.lightPowerRequestId;
    this.requestedLightPower = true;
    // An intervening ON/color/brightness request invalidates OFF deduplication.
    if (this.lastSent.led === 0) delete this.lastSent.led;
    this.pendingLightUpdate = target;
    if (this.lightUpdateTimer) clearTimeout(this.lightUpdateTimer);
    this.lightUpdateTimer = setTimeout(() => this.flushLightUpdate(), this.lightDebounceMs);
  }

  async flushLightUpdate() {
    if (this.lightUpdateTimer) clearTimeout(this.lightUpdateTimer);
    this.lightUpdateTimer = null;
    const target = this.pendingLightUpdate;
    this.pendingLightUpdate = null;
    if (!target || this.shuttingDown || this.requestedLightPower === false) return;
    if (!this.bed) {
      this.log.debug('Ignored light update because Bluetooth is unavailable.');
      return;
    }

    const { red, green, blue } = this.hsvToRgb(target.hue, target.saturation);
    this.lightUpdateInFlight += 1;
    try {
      const writes = [];
      let brightnessWritten = target.turnOn;
      if (target.turnOn) {
        writes.push(this.bed.turnLightOn(red, green, blue, target.brightness));
      } else {
        if (target.colorChanged) writes.push(this.bed.setColor(red, green, blue));
        if (target.brightnessChanged && !(
          this.lastSent.led === target.brightness &&
          Date.now() - (this.lastSentAt.led || 0) < this.duplicateWindowMs
        )) {
          writes.push(this.bed.set('led', target.brightness));
          brightnessWritten = true;
        }
      }
      const results = await Promise.all(writes);
      if (target.requestId !== this.lightPowerRequestId ||
        results.some((result) => result?.sent === false)) return;

      this.lightOn = true;
      this.values.led = target.brightness;
      this.rememberLightBrightness(target.brightness);
      if (brightnessWritten) {
        this.lastSent.led = target.brightness;
        this.lastSentAt.led = Date.now();
      }
      this.services.led.getCharacteristic(this.Characteristic.On).updateValue(true);
      this.services.led.getCharacteristic(this.Characteristic.Brightness).updateValue(target.brightness);
    } catch (error) {
      this.log.warn(`Failed to update light: ${error.message}`);
    } finally {
      this.lightUpdateInFlight -= 1;
    }
  }

  async waitForHomeKitWrite(operation) {
    let timer;
    try {
      await Promise.race([operation, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Bluetooth write timed out')), HOMEKIT_WRITE_TIMEOUT_MS);
      })]);
    } catch {
      const { HapStatusError, HAPStatus } = this.api.hap;
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    } finally {
      clearTimeout(timer);
    }
  }

  async requestLightOff() {
    if (this.shuttingDown) return;
    this.cancelLightUpdate();
    this.cancelDebounce('led');
    const alreadyRequested = this.requestedLightPower === false;
    this.requestedLightPower = false;
    this.rememberLightBrightness(this.values.led);
    if (alreadyRequested && this.lightOffPromise) return this.lightOffPromise;
    if (alreadyRequested && this.lastSent.led === 0 &&
      Date.now() - (this.lastSentAt.led || 0) < this.duplicateWindowMs) return;

    const requestId = ++this.lightPowerRequestId;
    if (!this.bed) {
      throw new Error('Bluetooth unavailable');
    }
    const operation = (async () => {
      try {
        const result = await this.bed.setLightPower(false);
        if (requestId !== this.lightPowerRequestId || result?.sent === false) return;
        this.lightOn = false;
        this.values.led = 0;
        this.lastSent.led = 0;
        this.lastSentAt.led = Date.now();
        this.services.led.getCharacteristic(this.Characteristic.On).updateValue(false);
        this.services.led.getCharacteristic(this.Characteristic.Brightness).updateValue(0);
      } catch (error) {
        this.log.warn(`Failed to turn light off: ${error.message}`);
        throw error;
      }
    })();
    this.lightOffPromise = operation;
    try {
      await operation;
    } finally {
      if (this.lightOffPromise === operation) this.lightOffPromise = null;
    }
  }

  hsvToRgb(hue, saturation) {
    const h = ((Number(hue) % 360) + 360) % 360;
    const s = Math.max(0, Math.min(100, Number(saturation))) / 100;

    const c = s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = 1 - c;

    let r = 0;
    let g = 0;
    let b = 0;

    if (h < 60) {
      r = c; g = x;
    } else if (h < 120) {
      r = x; g = c;
    } else if (h < 180) {
      g = c; b = x;
    } else if (h < 240) {
      g = x; b = c;
    } else if (h < 300) {
      r = x; b = c;
    } else {
      r = c; b = x;
    }

    return {
      red: Math.round((r + m) * 255),
      green: Math.round((g + m) * 255),
      blue: Math.round((b + m) * 255),
    };
  }

  rgbToHsv(red, green, blue) {
    const r = red / 255;
    const g = green / 255;
    const b = blue / 255;

    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const delta = max - min;

    let hue = 0;

    if (delta !== 0) {
      if (max === r) {
        hue = 60 * (((g - b) / delta) % 6);
      } else if (max === g) {
        hue = 60 * (((b - r) / delta) + 2);
      } else {
        hue = 60 * (((r - g) / delta) + 4);
      }
    }

    if (hue < 0) {
      hue += 360;
    }

    const saturation = max === 0 ? 0 : (delta / max) * 100;

    return {
      hue: Math.round(hue),
      saturation: Math.round(saturation),
    };
  }

  cancelDebounce(zone) {
    if (this.debounceTimers[zone]) {
      clearTimeout(this.debounceTimers[zone]);
      delete this.debounceTimers[zone];
    }

    delete this.pendingValues[zone];
  }

  scheduleSet(zone, value, delayMs) {
    if (this.debounceTimers[zone]) {
      clearTimeout(this.debounceTimers[zone]);
    }

    this.pendingValues[zone] = value;

    this.debounceTimers[zone] = setTimeout(async () => {
      delete this.debounceTimers[zone];

      const finalValue = this.pendingValues[zone];
      delete this.pendingValues[zone];

      await this.sendSet(zone, finalValue);
    }, delayMs);
  }

  async sendSet(zone, value, options) {
    const finalValue = Math.max(
      0,
      Math.min(100, Math.round(Number(value))),
    );

    const now = Date.now();

    if (
      this.lastSent[zone] === finalValue &&
      now - (this.lastSentAt[zone] || 0) < this.duplicateWindowMs
    ) {
      this.log.debug(`Skipped duplicate ${zone} ${finalValue}%`);
      return;
    }

    if (!this.bed) {
      if (options?.waitForTransmission) throw new Error('Bluetooth unavailable');
      this.log.debug(
        `Ignored ${zone} ${finalValue}% because Bluetooth is unavailable.`,
      );
      return;
    }

    try {
      const result = await this.bed.set(zone, finalValue, options);

      if (result?.sent !== false) {
        this.lastSent[zone] = finalValue;
        this.lastSentAt[zone] = now;
      } else if (result?.queued) {
        this.log.debug(`Queued ${zone} ${finalValue}% for the bed controller.`);
      }
    } catch (error) {
      this.log.warn(`Failed to set ${zone} to ${finalValue}%: ${error.message}`);
      if (options?.waitForTransmission) throw error;
    }
  }

  updatePosition(position) {
    let changed = false;

    for (const zone of ['head', 'feet', 'lumbar']) {
      if (typeof position[zone] !== 'number') continue;

      const value = Math.max(
        0,
        Math.min(100, Math.round(position[zone])),
      );

      if (this.values[zone] !== value) {
        changed = true;
      }

      this.values[zone] = value;

      if (this.lastSent[zone] !== value) {
        delete this.lastSent[zone];
        delete this.lastSentAt[zone];
      }

      const service = this.services[zone];

      service
        .getCharacteristic(this.Characteristic.Brightness)
        .updateValue(value);

      service
        .getCharacteristic(this.Characteristic.On)
        .updateValue(value > 0);
    }

    if (changed) {
      this.log.info(
        `Bed position: Head ${this.values.head}%, Feet ${this.values.feet}%, Lumbar ${this.values.lumbar}%`,
      );
    }
  }

  updateColorState(rgb) {
    if (
      typeof rgb?.red !== 'number' ||
      typeof rgb?.green !== 'number' ||
      typeof rgb?.blue !== 'number'
    ) {
      return;
    }

    const color = this.rgbToHsv(
      rgb.red,
      rgb.green,
      rgb.blue,
    );

    this.color = color;

    this.services.led
      .getCharacteristic(this.Characteristic.Hue)
      .updateValue(color.hue);

    this.services.led
      .getCharacteristic(this.Characteristic.Saturation)
      .updateValue(color.saturation);

    this.log.debug(
      `Light color: RGB(${rgb.red}, ${rgb.green}, ${rgb.blue}) ` +
      `Hue ${color.hue}°, Saturation ${color.saturation}%`,
    );
  }

  updateLightState(on) {
    this.lightOn = Boolean(on);
    if (this.lightOn && this.lastSent.led === 0) delete this.lastSent.led;
    if (!this.pendingLightUpdate && !this.lightUpdateInFlight &&
      !this.lightOffPromise && !this.bed?.pendingLightCommands?.size) {
      this.requestedLightPower = this.lightOn;
    }

    if (!this.lightOn) {
      this.rememberLightBrightness(this.values.led);
      this.values.led = 0;
    } else if (this.values.led === 0) {
      this.values.led = this.lastLightBrightness;
    }

    this.services.led
      .getCharacteristic(this.Characteristic.On)
      .updateValue(this.lightOn);

    this.services.led
      .getCharacteristic(this.Characteristic.Brightness)
      .updateValue(this.values.led);
  }

  async shutdown() {
    this.shuttingDown = true;
    this.lightPowerRequestId += 1;
    this.cancelLightUpdate();
    for (const timer of Object.values(this.debounceTimers)) {
      clearTimeout(timer);
    }

    if (this.bed) {
      await this.bed.shutdown();
      this.bed = null;
    }
  }
}
