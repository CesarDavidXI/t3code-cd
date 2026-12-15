// oxlint-disable effecttsgo/node-builtin-import -- Writes and reads a real temporary directory for the synchronous profile file helpers.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

import {
  formatProfileLabel,
  normalizeProfile,
  readActiveProfile,
  toDesktopProfileId,
  writeActiveProfile,
} from "./DesktopProfile.ts";

describe("DesktopProfile", () => {
  it("maps the default profile to an unsuffixed path and normalizes names", () => {
    assert.isUndefined(normalizeProfile(undefined));
    assert.isUndefined(normalizeProfile("personal"));
    assert.equal(normalizeProfile(" Work Stuff! "), "work-stuff");
  });

  it("maps unknown profiles to personal and labels both ids", () => {
    assert.equal(toDesktopProfileId("work"), "work");
    assert.equal(toDesktopProfileId("Work"), "work");
    assert.equal(toDesktopProfileId("side-project"), "personal");
    assert.equal(toDesktopProfileId(undefined), "personal");
    assert.equal(formatProfileLabel("work"), "Work");
    assert.equal(formatProfileLabel("personal"), "Personal");
  });

  it("round-trips the active profile through a custom file name", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-profile-"));
    try {
      assert.isUndefined(readActiveProfile(directory, "c3code-active-profile"));
      writeActiveProfile(directory, "work", "c3code-active-profile");
      assert.equal(readActiveProfile(directory, "c3code-active-profile"), "work");
      assert.isUndefined(readActiveProfile(directory));
      writeActiveProfile(directory, "personal", "c3code-active-profile");
      assert.isUndefined(readActiveProfile(directory, "c3code-active-profile"));
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
});
