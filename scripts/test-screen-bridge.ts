import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { bridgeCommands, openBridge, type BridgeContext } from "../tools/screen-bridge.js";

const ctx: BridgeContext = { origin: [100, 50], size: [800, 600], cursor: null, elementPoint: () => [110, 70] };
assert.deepEqual(bridgeCommands({ type: "right_click", x: 300, y: 250 }, ctx), ["click 200 200 right"]);
assert.deepEqual(bridgeCommands({ type: "scroll", direction: "down" }, ctx), ["wheel 200 200 -3"]);
assert.deepEqual(bridgeCommands({ type: "double_click", elementId: 1 }, ctx), ["click 10 20", "click 10 20"]);
assert.deepEqual(bridgeCommands({ type: "hotkey", keys: ["LeftControl", "S"] }, ctx), ["key ctrl+s"]);
assert.deepEqual(bridgeCommands({ type: "type", text: "a\nshot x.png", clearBefore: true }, ctx), ["key ctrl+a", "key backspace", "text a", "key enter", "text shot x.png"]);
assert.throws(() => bridgeCommands({ type: "hotkey", keys: ["ctrl", "g"] }, ctx), /screen_bridge_failed/);
assert.throws(() => bridgeCommands({ type: "click", x: 99, y: 60 }, ctx), /outside the window/);
assert.throws(() => bridgeCommands({ type: "scroll", direction: "left" }, ctx), /horizontal/);

const pipe = process.platform === "win32" ? "\\\\.\\pipe\\venira_bridge_test_" + process.pid : path.join(os.tmpdir(), "vb-" + process.pid + ".sock");
assert.equal(await openBridge(pipe), null);
const server = net.createServer((socket) => {
  socket.on("data", (data) => {
    const line = String(data).trim();
    socket.write(line === "hello 1" ? "ok proto=1 size=800x600 shot_dir=C:\\shots\n" : line === "size" ? "ok 800x600\n" : "err parse bad\n");
  });
});
await new Promise<void>((done) => server.listen(pipe, done));
const client = await openBridge(pipe);
assert.ok(client);
assert.deepEqual(client.hello.size, [800, 600]);
assert.equal(await client.send("size"), "ok 800x600");
await assert.rejects(client.send("nope"), /err parse/);
await assert.rejects(client.send("size\nsize"), /span lines/);
client.close();
server.close();
console.log("screen-bridge: ok");
