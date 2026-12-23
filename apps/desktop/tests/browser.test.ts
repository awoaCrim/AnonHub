import { describe, expect, it } from "vitest";

import { appExecutable, browserProfile, type BrowserSystem, findBrowser, inspectAddress } from "../src/browser.js";

function system(platform: NodeJS.Platform, files: string[], registry: Record<string, string> = {}, env: NodeJS.ProcessEnv = {}): BrowserSystem {
  return {
    platform,
    env,
    home: "/Users/someone",
    exists: (path) => files.includes(path),
    registry: async (key, name) => registry[name ? `${key}|${name}` : key],
  };
}

const WINDOWS_ENV = { LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local", ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)" };
const CHOICE = "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice|ProgId";

describe("findBrowser", () => {
  it("takes the Windows default browser when it is a Chromium browser", async () => {
    const chromium = "C:\\Users\\someone\\AppData\\Local\\Chromium\\Application\\chrome.exe";
    const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const found = await findBrowser(
      system(
        "win32",
        [chromium, edge],
        { [CHOICE]: "ChromiumHTM.ABC", "HKCR\\ChromiumHTM.ABC\\shell\\open\\command": `"${chromium}" --single-argument %1` },
        WINDOWS_ENV,
      ),
    );
    expect(found).toBe(chromium);
  });

  it("passes over a default browser it cannot drive", async () => {
    const firefox = "C:\\Program Files\\Mozilla Firefox\\firefox.exe";
    const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const found = await findBrowser(
      system(
        "win32",
        [firefox, edge],
        { [CHOICE]: "FirefoxURL-308046B0AF4A39CB", "HKCR\\FirefoxURL-308046B0AF4A39CB\\shell\\open\\command": `"${firefox}" -osint -url "%1"` },
        WINDOWS_ENV,
      ),
    );
    expect(found).toBe(edge);
  });

  it("finds a browser registered in App Paths outside the usual folders", async () => {
    const chrome = "D:\\Apps\\Chrome\\chrome.exe";
    const found = await findBrowser(
      system("win32", [chrome], { "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe": chrome }, WINDOWS_ENV),
    );
    expect(found).toBe(chrome);
  });

  it("finds Chromium in the user's local application data on Windows", async () => {
    const chromium = "C:\\Users\\someone\\AppData\\Local\\Chromium\\Application\\chrome.exe";
    expect(await findBrowser(system("win32", [chromium], {}, WINDOWS_ENV))).toBe(chromium);
  });

  it("finds Brave on macOS", async () => {
    const brave = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
    expect(await findBrowser(system("darwin", [brave]))).toBe(brave);
  });

  it("finds a browser command anywhere on the Linux PATH", async () => {
    const chromium = "/opt/chromium/bin/chromium";
    expect(await findBrowser(system("linux", [chromium], {}, { PATH: "/opt/chromium/bin:/usr/local/bin" }))).toBe(chromium);
  });

  it("finds nothing when no Chromium browser is installed", async () => {
    expect(await findBrowser(system("win32", [], {}, WINDOWS_ENV))).toBeUndefined();
  });
});

describe("appExecutable", () => {
  it("opens a macOS application bundle to its program", () => {
    expect(appExecutable("/Applications/Chromium.app")).toBe("/Applications/Chromium.app/Contents/MacOS/Chromium");
    expect(appExecutable("/usr/bin/chromium")).toBe("/usr/bin/chromium");
  });
});

describe("browserProfile", () => {
  it("finds the person's own profile of an installed browser", () => {
    const windows = system("win32", [], {}, WINDOWS_ENV);
    const data = "C:\\Users\\someone\\AppData\\Local";
    expect(browserProfile("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", windows)).toBe(`${data}\\Microsoft\\Edge\\User Data`);
    expect(browserProfile("C:\\Program Files\\Google\\Chrome Beta\\Application\\chrome.exe", windows)).toBe(`${data}\\Google\\Chrome Beta\\User Data`);
    expect(browserProfile("D:\\Apps\\Chrome\\chrome.exe", windows)).toBe(`${data}\\Google\\Chrome\\User Data`);
    expect(browserProfile("C:\\Program Files\\Mozilla Firefox\\firefox.exe", windows)).toBeUndefined();
    const support = "/Users/someone/Library/Application Support";
    expect(browserProfile("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", system("darwin", []))).toBe(`${support}/Google/Chrome`);
    expect(browserProfile("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", system("darwin", []))).toBe(`${support}/Microsoft Edge`);
    expect(browserProfile("/usr/bin/google-chrome-stable", system("linux", []))).toBe("/Users/someone/.config/google-chrome");
  });

  it("names the page where the person lets the bot in", () => {
    expect(inspectAddress("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe")).toBe("edge://inspect/#remote-debugging");
    expect(inspectAddress("/usr/bin/chromium")).toBe("chrome://inspect/#remote-debugging");
  });
});
