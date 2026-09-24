/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// @ts-check

import { Component } from "../component.js";
import { Logger } from "../logger.js";

import { IBindable, property } from "../../shared/property.js";

import { SiteContext } from "./siteContext.js";
import { ProxyUtils } from "./proxyUtils.js";
import { PropertyType } from "../../shared/ipc.js";

const log = Logger.logger("ProxyHandler");

/**
 * This class manages tasks related to creating and storing
 * proxy information to be used by the UI and RequestHandler.
 *
 */
export class ProxyHandler extends Component {
  // Things to expose to the UI
  static properties = {
    siteContexts: PropertyType.Bindable,
    addSiteContext: PropertyType.Function,
    removeContextForOrigin: PropertyType.Function,
  };

  /**
   *
   * @param {*} receiver
   * @param {VPNController} controller Instance of the VPNController that manages VPN states.
   */
  constructor(receiver, controller) {
    super(receiver);
    this.controller = controller;
    //@ts-ignore - Bug in the Typeinfo
    browser.runtime.getPlatformInfo((info) => {
      this.#mPlatformOs = info.os;
      if (info.os === "linux") {
        // Linux provides bypass via a UNIX domain socket.
        this.#mLocalProxyInfo.value = [
          {
            type: "socks",
            host: "file:/var/run/mozillavpn.proxy",
            port: 1234,
            proxyDNS: true,
          },
        ];
      } else if (info.os === "mac") {
        // macOS provides bypass via a UNIX domain socket.
        this.#mLocalProxyInfo.value = [
          {
            type: "socks",
            host: "file:/var/tmp/mozillavpn.proxy",
            port: 1234,
            proxyDNS: true,
          },
        ];
      } else if (info.os === "win") {
        // Windows uses a service on a well-known TCP port.
        this.#mLocalProxyInfo.value = [
          {
            type: "socks",
            host: "localhost",
            port: 8123,
            proxyDNS: true,
          },
        ];
      } else {
        // Not supported on this platform
        this.#mLocalProxyInfo.value = [];
      }
    });

    const applyValidBrowserProxy = (setting) => {
      if (ProxyUtils.browserProxySettingIsValid(setting.value)) {
        this.#browserProxySettings.set(setting.value);
        return;
      }
      this.#browserProxySettings.set(null);
    };
    // Listen to browser proxy settings changes
    browser.proxy.settings.get({}).then(applyValidBrowserProxy);
    browser.proxy.settings.onChange.addListener(applyValidBrowserProxy);
    // Every 10 Minutes Check poll the proxy settings
    // As browser.proxy.settings.onChange does not seem
    // to notify us if the user Changes the setting,
    // just another extension would...
    setInterval(() => {
      browser.proxy.settings.get().then(applyValidBrowserProxy);
    }, 600000);
  }

  /** @type {VPNState | undefined} */
  controllerState;
  /** @type {Array <ServerCountry> } */
  servers;

  #mSiteContexts = property(new Map());
  #lastChangedOrigin = property("");
  #mProxyMap = property(new Map());
  #mLocalProxyInfo = property([]);
  #mCurrentExitRelays = property([]);
  #browserProxySettings = property(null);
  #mPlatformOs = "unknown";

  /** @type {IBindable<Map<String, SiteContext>>} */
  get siteContexts() {
    return this.#mSiteContexts.readOnly;
  }

  /**
   * Returns an array containing proxy information
   * for the user's local socks proxy.
   *  @type {IBindable<Map<String, Array>>}
   *  */
  get localProxyInfo() {
    return this.#mLocalProxyInfo.readOnly;
  }

  /**
   * Returns a map of origins and proxy information
   * for sites with special proxy settings.
   * @type {IBindable<Map<String, Map>>}
   * */
  get proxyMap() {
    return this.#mProxyMap.readOnly;
  }

  /**
   * Returns an Object containing proxy information
   *
   * Is empty if the user has not set a proxy
   * or the proxy is invalid.
   */
  get browserProxySettings() {
    return this.#browserProxySettings.readOnly;
  }

  /**
   * Returns the array of proxyInfo objects,
   * in the VPN client's current server
   * location.
   * @type {IBindable<Array<any>>}
   * */
  get currentExitRelays() {
    return this.#mCurrentExitRelays.readOnly;
  }
  /**
   * Returns a bindable containing the last origin
   * whos siteContext got changed
   * @type {IBindable<String>}
   * */
  get lastChangedOrigin() {
    return this.#lastChangedOrigin.readOnly;
  }

  async init() {
    log("Initializing ProxyHandler");

    this.controller.servers.subscribe((s) => (this.servers = s));

    this.controller.state.subscribe((s) => {
      this.controllerState = s;
      this.processClientStateChanges(s);
    });
    this.#mSiteContexts.value = await this.#getSiteContexts();
  }

  /**
   *
   * @param {VPNState} vpnState
   * @returns
   */
  processClientStateChanges(vpnState) {
    console.log(`Processing client state change ${vpnState}`);

    if (this.servers.length == 0) {
      console.log("No servers, unable to get exit location proxy info");
      return;
    }

    const { exitServerCity, exitServerCountry } = vpnState;
    if (exitServerCountry.code == "") {
      console.log(
        "No exit location information available, unable to get exit location proxy info"
      );
      return;
    }

    const proxies = ProxyUtils.getProxies(
      exitServerCountry.code,
      exitServerCity.code,
      this.servers
    );

    this.#mCurrentExitRelays.value = proxies;

    console.log(`Updated #mCurrentExitRelays to ${this.#mCurrentExitRelays}`);

    if (this.#mSiteContexts.value.size > 0) {
      this.updateProxyMap(this.#mSiteContexts.value, this.servers);
    }
  }

  updateProxyMap(newProxyMap, servers) {
    const result = new Map();
    newProxyMap.forEach((ctx, origin) => {
      if (ctx.excluded) {
        if (this.#browserProxySettings.value) {
          // If the user has set a proxy, we need to use it
          // instead of the local proxy.
          result.set(origin, this.#browserProxySettings.value);
          return;
        }
        result.set(origin, [...this.#mLocalProxyInfo.value]);
        return;
      }
      result.set(
        origin,
        ProxyUtils.getProxies(ctx.countryCode, ctx.cityCode, servers)
      );
    });
    this.#mProxyMap.value = result;
    return result;
  }

  /**
   *
   * @param {SiteContext} siteContext
   * @returns
   */
  async addSiteContext(siteContext) {
    if (!siteContext.origin && typeof siteContext.origin != "string") {
      throw new Error("Invalid Origin for Site context");
    }
    if (!siteContext.excluded) {
      // If the context is not to exclude, those are mandatory!
      if (!siteContext.cityCode) {
        throw new Error("Invalid cityCode");
      }
      if (!siteContext.countryCode) {
        throw new Error("Invalid countryCode");
      }
    }

    const siteContexts = await this.#mSiteContexts.value;
    siteContexts.set(siteContext.origin, { ...siteContext });
    this.#lastChangedOrigin.set(siteContext.origin);
    return this.#setSiteContexts(siteContexts);
  }

  /**
   * Reads the local Storage, returns a SiteContext Map
   * @returns {Promise<Map<string,SiteContext>}
   */
  async #getSiteContexts() {
    let { siteContexts } = await browser.storage.local.get([
      ProxyUtils.SiteContextsStorageKey,
    ]);
    if (!siteContexts) {
      siteContexts = new Map();
      await this.#setSiteContexts(siteContexts);
    }
    if (typeof siteContexts != typeof {}) {
      throw new Error("Site context was plluted!");
    }
    //@ts-ignore We assert it is an object
    if (siteContexts.__proto__ !== Map.prototype) {
      const out = new Map();
      Object.entries(siteContexts).forEach(([k, v]) => {
        out.set(k, v);
      });
      return out;
    }
    //@ts-ignore it is a map.
    return siteContexts;
  }
  /**
   * Removes the SiteContext of the provided origin
   * @param {string} origin - The origin to exclude.
   */
  async removeContextForOrigin(origin) {
    const siteContexts = this.#mSiteContexts.value;
    siteContexts.delete(origin);
    this.#lastChangedOrigin.set(origin);
    return this.#setSiteContexts(siteContexts);
  }

  /**
   * Stores the updated siteContexts map.
   * @param {Map} siteContexts - The site contexts map to store be stored.
   */
  async #setSiteContexts(siteContexts) {
    try {
      this.#mSiteContexts.value = siteContexts;
      this.updateProxyMap(this.#mSiteContexts.value, this.servers);
      await browser.storage.local.set({
        [ProxyUtils.SiteContextsStorageKey]: siteContexts,
      });
    } catch (error) {
      console.log(`Error setting site contexts: ${error.message}`);
    }
  }
}
