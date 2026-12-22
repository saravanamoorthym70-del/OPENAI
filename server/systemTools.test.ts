import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  copyFileTool,
  getInstalledAppsTool,
  listDirectoryTool,
  listProcessesTool,
  listServicesTool,
  makeDirectoryTool,
  resolveConfinedSystemPath,
  searchFilesTool,
} from "./systemTools.ts";

test("systemTools file operations work inside allowed root and block traversal, symlinks, secrets, and protected writes", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-sys-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-out-"));
  try {
    fs.writeFileSync(path.join(root, "alpha.ts"), "export const a = 1;\n", "utf8");
    fs.writeFileSync(path.join(root, ".env"), "SECRET=123\n", "utf8");
    const subDir = path.join(root, "sub");
    fs.mkdirSync(subDir);
    fs.writeFileSync(path.join(subDir, "beta.md"), "hello\n", "utf8");
    const outsideFile = path.join(outside, "outside.txt");
    fs.writeFileSync(outsideFile, "nope\n", "utf8");
    fs.symlinkSync(outsideFile, path.join(root, "escape.txt"));

    // list_directory omits sensitive .env even when showHidden=true
    const listed = listDirectoryTool({ path: root, showHidden: true }, [root]);
    assert.equal(listed.ok, true);
    assert.ok(listed.entries?.some((e) => e.name === "alpha.ts"));
    assert.ok(!listed.entries?.some((e) => e.name === ".env"));

    // search_files finds matches and skips .env and symlinks
    const searched = searchFilesTool({ path: root, query: "beta" }, [root]);
    assert.equal(searched.ok, true);
    assert.equal(searched.matches?.length, 1);
    assert.equal(searched.matches?.[0].name, "beta.md");

    const searchedEnv = searchFilesTool({ path: root, query: ".env" }, [root]);
    assert.equal(searchedEnv.ok, true);
    assert.equal(searchedEnv.matches?.length, 0);

    // make_directory
    const mk = makeDirectoryTool({ path: path.join(root, "nested", "folder") }, [root]);
    assert.equal(mk.ok, true);
    assert.equal(mk.created, true);

    // copy_file
    const cp = copyFileTool({ source: path.join(root, "alpha.ts"), destination: path.join(root, "alpha-copy.ts") }, [root]);
    assert.equal(cp.ok, true);
    assert.equal(fs.existsSync(path.join(root, "alpha-copy.ts")), true);

    // copy_file refuses overwrite without flag
    const cpDup = copyFileTool({ source: path.join(root, "alpha.ts"), destination: path.join(root, "alpha-copy.ts") }, [root]);
    assert.equal(cpDup.ok, false);

    // Security rejections
    assert.equal(resolveConfinedSystemPath("../etc/passwd", [root]).ok, false);
    assert.equal(resolveConfinedSystemPath(path.join(root, "escape.txt"), [root]).ok, false);
    assert.equal(resolveConfinedSystemPath(path.join(root, ".env"), [root]).ok, false);
    assert.equal(resolveConfinedSystemPath(path.join(root, "src/ultron/server/linux_desktop_control.py"), [root], { forWrite: true }).ok, false);
    assert.equal(resolveConfinedSystemPath(path.join(root, "scripts/start-ultron-linux.sh"), [root], { forWrite: true }).ok, false);
    assert.equal(copyFileTool({ source: path.join(root, "alpha.ts"), destination: path.join(root, "scripts/start-ultron-linux.sh"), overwrite: true }, [root]).ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("systemTools inspection operations return safe structured results", async () => {
  const procs = await listProcessesTool({ limit: 10 });
  assert.equal(procs.ok, true);
  assert.ok(Array.isArray(procs.processes));

  const services = await listServicesTool({ scope: "system", limit: 10 });
  assert.equal(services.ok, true);
  assert.ok(Array.isArray(services.services));

  const apps = await getInstalledAppsTool({ limit: 20 });
  assert.equal(apps.ok, true);
  assert.ok(Array.isArray(apps.apps));
});
