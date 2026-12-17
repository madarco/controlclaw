/**
 * A fake Docker for the DB-backed tests: it keeps networks, containers, volumes and images in
 * memory, records every call, and answers the commands the console makes (`docker-box.server.ts`,
 * `docker-provision.server.ts`, `front-proxy.server.ts`). `fail` makes the commands that start with
 * it fail. Not a test file: the tests import it.
 */
import { cuid } from "@/lib/db";
import type { DockerTarget, RunResult } from "./docker-target.server";

export type Net = { labels: Record<string, string>; subnet: string; internal: boolean };
export type Box = {
  labels: Record<string, string>;
  networks: Map<string, string | null>;
  state: "created" | "running" | "exited";
  memoryMb: number;
  image: string;
  /** What the last `docker cp` held: its tar headers as lines, then the raw bytes. */
  files: string;
  /** The files written into it by `docker cp` (by full path), and moved or copied by `exec`. */
  fs: Map<string, string>;
  /** The mode and owner each `docker cp` gave a file (by full path): "<mode> <uid>:<gid>". */
  owners?: Map<string, string>;
};

/** A Docker that answers the calls the console makes, from memory. `fail` makes one command fail. */
export class FakeDocker {
  nets = new Map<string, Net>();
  boxes = new Map<string, Box>();
  images = new Set<string>();
  volumes = new Map<string, Record<string, string>>();
  calls: string[][] = [];
  execs: { name: string; stdin: string }[] = [];
  /** Which image store's words `docker pull` uses: the classic one, or containerd (Docker 29's default). */
  imageStore: "classic" | "containerd" = "classic";
  /** The images `docker pull` finds. */
  pullable = new Set<string>();
  /**
   * The platforms the registry has for an image, as an index (`docker pull` refuses a host platform
   * not in it) or, with `single`, as one plain manifest (pulled whatever the host). Absent: an index
   * with both.
   */
  platforms = new Map<string, { platforms: string[]; single?: boolean }>();
  /** What the images on the host are built for (`docker image inspect {{.Architecture}}`). */
  imageArch = new Map<string, string>();
  /** An image's `com.controlclaw.features` label (`docker image inspect … .Config.Labels`), by name. */
  imageFeatures = new Map<string, string>();
  /** Images a pull left untagged (the classic store keeps the old one when a tag moves), by id. */
  dangling = new Set<string>();
  imageId = (name: string) => `sha256:${this.imageArch.get(name) ?? this.hostPlatform()}-${name}`;
  /** What `docker info` says for Architecture. */
  arch = "x86_64";
  /** What `docker info` says for OperatingSystem, and MemTotal. */
  os = "Ubuntu 24.04";
  memTotal = 16_000_000_000;
  /** The host's platform, as `docker version {{.Server.Arch}}` says it. */
  hostPlatform = () => (this.arch === "aarch64" ? "arm64" : this.arch === "x86_64" ? "amd64" : this.arch);
  /** What `docker info` says for NCPU. */
  cpus = 4;
  fail: string | null = null;
  ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
  no = (stderr = "Error: No such object"): RunResult => ({ code: 1, stdout: "", stderr });
  target(): DockerTarget {
    // The console's own check, run against this fake's answers.
    const t: DockerTarget = {
      kind: "local",
      run: async (args, o) => this.run(args, o?.stdin),
      check: async () => (await import("./docker-target.server")).checkTarget(t, { kind: "local" }),
      close: async () => {},
    };
    return t;
  }
  run(args: string[], stdin?: string | Buffer): RunResult {
    this.calls.push(args);
    const [a, b] = args;
    if (this.fail !== null && args.join(" ").startsWith(this.fail)) return this.no("injected failure");
    const after = (flag: string) => args[args.indexOf(flag) + 1];
    const last = args.at(-1)!;
    const filters = () => args.flatMap((x, i) => (x === "--filter" ? [args[i + 1].replace(/^label=/, "").split(/=(.*)/).slice(0, 2)] : []));
    const labelsOf = () => Object.fromEntries(args.flatMap((x, i) => (x === "--label" ? [args[i + 1].split(/=(.*)/).slice(0, 2)] : [])));
    if (a === "version") return this.ok(args.includes("{{.Server.Arch}}") ? this.hostPlatform() : "29.1.3");
    if (a === "info" && args.includes("{{.NCPU}}")) return this.ok(String(this.cpus));
    if (a === "info" && args.includes("{{json .}}")) {
      return this.ok(JSON.stringify({ ServerVersion: "29.1.3", Architecture: this.arch, OperatingSystem: this.os, OSType: "linux", SecurityOptions: [], NCPU: this.cpus, MemTotal: this.memTotal }));
    }
    if (a === "compose" && b === "version") return this.ok("2.40.3");
    if (a === "network" && b === "ls") {
      const f = filters();
      return this.ok([...this.nets].filter(([, n]) => f.every(([k, v]) => n.labels[k] === v)).map(([name]) => name).join("\n"));
    }
    if ((a === "network" || a === "container") && b === "inspect" && args.includes("{{.Id}}")) {
      return (a === "network" ? this.nets : this.boxes).has(last) ? this.ok(last) : this.no();
    }
    if (a === "network" && b === "inspect" && !args.includes("--format")) {
      const ids = args.slice(args.indexOf("--") + 1);
      if (ids.some((n) => !this.nets.has(n))) return this.no();
      return this.ok(JSON.stringify(ids.map((n) => ({ Id: n, Name: n, Internal: this.nets.get(n)!.internal, Labels: this.nets.get(n)!.labels, IPAM: { Config: [{ Subnet: this.nets.get(n)!.subnet }] } }))));
    }
    if (a === "container" && b === "inspect" && !args.includes("--format")) {
      const ids = args.slice(args.indexOf("--") + 1);
      if (ids.some((n) => !this.boxes.has(n))) return this.no(`Error: No such container: ${ids.find((n) => !this.boxes.has(n))}`);
      return this.ok(
        JSON.stringify(
          ids.map((n) => {
            const x = this.boxes.get(n)!;
            return {
              Id: n,
              Name: `/${n}`,
              Config: { Labels: x.labels, Image: x.image },
              State: { Running: x.state === "running" },
              NetworkSettings: {
                Networks: Object.fromEntries([...x.networks].map(([net, ip]) => [net, { IPAddress: x.state === "running" ? (ip ?? "") : "", NetworkID: net, IPAMConfig: ip ? { IPv4Address: ip } : null }])),
              },
            };
          }),
        ),
      );
    }
    if (a === "network" && b === "inspect") {
      if (args.includes("{{json .Labels}}")) return this.nets.has(last) ? this.ok(JSON.stringify(this.nets.get(last)!.labels)) : this.no();
      if (args.some((x) => x.startsWith("{{.Internal}}"))) {
        const n = this.nets.get(last);
        return n ? this.ok(n.internal ? "true isolated" : "false <no value>") : this.no();
      }
      const ids = args.slice(args.indexOf("--") + 1);
      return this.ok(ids.map((n) => this.nets.get(n)?.subnet ?? "").join(" "));
    }
    if (a === "network" && b === "create") {
      if (this.nets.has(last)) return this.no("network with name already exists");
      this.nets.set(last, { labels: labelsOf(), subnet: after("--subnet"), internal: args.includes("--internal") });
      return this.ok(cuid());
    }
    if (a === "network" && b === "rm") {
      // As Docker: a network a container is still on (running or not) is not removed.
      if ([...this.boxes.values()].some((x) => x.networks.has(last))) return this.no(`error while removing network: network ${last} has active endpoints`);
      return this.nets.delete(last) ? this.ok() : this.no();
    }
    if (a === "network" && (b === "connect" || b === "disconnect")) {
      const i = args.indexOf("--");
      const [net, box] = [args[i + 1], args[i + 2]];
      const x = this.boxes.get(box);
      if (!x) return this.no();
      if (b === "connect") {
        if (x.networks.has(net)) return this.no("endpoint with name already exists in network");
        x.networks.set(net, args.includes("--ip") ? after("--ip") : null);
      } else if (!x.networks.delete(net)) return this.no("container is not connected to the network");
      return this.ok();
    }
    if (a === "image" && b === "inspect") {
      if (this.dangling.has(last)) return this.ok(args.includes("{{len .RepoTags}}") ? "0" : last);
      // An image looked up by the id a create was given (`ensureFirstPublishedImage`).
      const byId = [...this.images].find((n) => this.imageId(n) === last);
      if (byId && args.some((x) => x.includes("com.controlclaw.features"))) return this.ok(this.imageFeatures.get(byId) ?? "<no value>");
      if (byId) return this.ok(args.includes("{{.Architecture}}") ? (this.imageArch.get(byId) ?? this.hostPlatform()) : last);
      if (!this.images.has(last)) return this.no();
      if (args.includes("{{len .RepoTags}}")) return this.ok("1");
      if (args.includes("{{.Id}} {{.Architecture}}")) return this.ok(`${this.imageId(last)} ${this.imageArch.get(last) ?? this.hostPlatform()}`);
      if (args.includes("{{.Id}}")) return this.ok(this.imageId(last));
      return this.ok(args.includes("{{.Architecture}}") ? (this.imageArch.get(last) ?? this.hostPlatform()) : "sha256:x");
    }
    if (a === "image" && b === "rm") {
      if (this.dangling.delete(last)) return this.ok();
      this.images.delete(last);
      this.imageArch.delete(last);
      return this.ok();
    }
    if (a === "manifest" && b === "inspect") {
      // `docker manifest inspect --verbose`, as the CLI prints it.
      if (!this.pullable.has(last)) return this.no(`no such manifest: ${last}`);
      const p = this.platforms.get(last) ?? { platforms: ["amd64", "arm64"] };
      const entries = p.platforms.map((arch) => ({ Ref: last, Descriptor: { mediaType: "application/vnd.oci.image.manifest.v1+json", platform: { architecture: arch, os: "linux" } } }));
      return this.ok(JSON.stringify(p.single ? entries[0] : [...entries, { Ref: last, Descriptor: { platform: { architecture: "unknown", os: "unknown" } } }]));
    }
    if (a === "pull") {
      // Only the images this fake registry has (`pullable`).
      // A tag the registry does not have, in each image store's words (as Docker 29 prints them).
      if (!this.pullable.has(last)) {
        return this.no(
          this.imageStore === "containerd" ? `Error response from daemon: failed to resolve reference "${last}": ${last}: not found` : "Error response from daemon: manifest unknown",
        );
      }
      const p = this.platforms.get(last) ?? { platforms: ["amd64", "arm64"] };
      const host = this.hostPlatform();
      if (!p.single && !p.platforms.includes(host)) {
        const name = host === "arm64" ? "linux/arm64/v8" : `linux/${host}`;
        return this.no(
          this.imageStore === "containerd"
            ? `Error response from daemon: no matching manifest for ${name} in the manifest list entries: no match for platform in manifest: not found`
            : `Error response from daemon: no matching manifest for ${name} in the manifest list entries`,
        );
      }
      const arch = p.single ? p.platforms[0] : host;
      if (this.images.has(last) && (this.imageArch.get(last) ?? host) !== arch) this.dangling.add(this.imageId(last));
      this.images.add(last);
      this.imageArch.set(last, arch);
      return this.ok();
    }
    if (a === "build") {
      this.images.add(after("-t"));
      return this.ok();
    }
    if (a === "create") {
      const name = after("--name");
      if (this.boxes.has(name)) return this.no("Conflict. The container name is already in use");
      this.boxes.set(name, {
        labels: labelsOf(),
        networks: new Map([[after("--network"), args.includes("--ip") ? after("--ip") : null]]),
        state: "created",
        memoryMb: Number(after("--memory").replace("m", "")),
        image: last,
        files: "",
        fs: new Map(),
      });
      return this.ok(`id-${name}`);
    }
    if (a === "cp") {
      const name = args[2].split(":")[0];
      const x = this.boxes.get(name);
      if (!x || !stdin) return this.no();
      // What the tar holds, read from its headers (portable: no tar listing): "<mode> <uid>:<gid> <name>" lines, then the bytes.
      const buf = Buffer.from(stdin);
      const lines: string[] = [];
      for (let at = 0; at + 512 <= buf.length; ) {
        const h = buf.subarray(at, at + 512);
        if (h.every((b) => b === 0)) break;
        const str = (o: number, n: number) => h.subarray(o, o + n).toString("latin1").split("\0")[0];
        const size = parseInt(str(124, 12).trim() || "0", 8);
        lines.push(`${parseInt(str(100, 8), 8).toString(8)} ${parseInt(str(108, 8), 8)}:${parseInt(str(116, 8), 8)} ${str(0, 100)}`);
        at += 512 + Math.ceil(size / 512) * 512;
      }
      x.files = lines.join("\n") + "\n" + buf.toString("latin1");
      const dir = args[2].split(":")[1] ?? "/";
      for (let at = 0; at + 512 <= buf.length; ) {
        const h = buf.subarray(at, at + 512);
        if (h.every((b) => b === 0)) break;
        const name = h.subarray(0, 100).toString("latin1").split("\0")[0];
        const size = parseInt(h.subarray(124, 136).toString("latin1").split("\0")[0].trim() || "0", 8);
        x.fs.set(`${dir.replace(/\/$/, "")}/${name}`, buf.subarray(at + 512, at + 512 + size).toString("utf8"));
        const oct = (o: number, n: number) => parseInt(h.subarray(o, o + n).toString("latin1").split("\0")[0], 8);
        (x.owners ??= new Map()).set(`${dir.replace(/\/$/, "")}/${name}`, `${oct(100, 8).toString(8)} ${oct(108, 8)}:${oct(116, 8)}`);
        at += 512 + Math.ceil(size / 512) * 512;
      }
      return this.ok();
    }
    if (a === "start" || a === "stop" || a === "restart") {
      const x = this.boxes.get(last);
      if (!x) return this.no();
      x.state = a === "stop" ? "exited" : "running";
      return this.ok(last);
    }
    if (a === "rm") return this.boxes.delete(last) ? this.ok() : this.no();
    if (a === "volume" && b === "create") {
      if (!this.volumes.has(last)) this.volumes.set(last, labelsOf());
      return this.ok(last);
    }
    if (a === "volume" && b === "inspect") return this.volumes.has(last) ? this.ok(JSON.stringify(this.volumes.get(last))) : this.no();
    if (a === "volume" && b === "rm") return this.volumes.delete(last) ? this.ok() : this.no();
    if (a === "kill") return this.boxes.get(last)?.state === "running" ? this.ok(last) : this.no("container is not running");
    // A throwaway `docker run --rm` (the front proxy's config check): it answers yes.
    if (a === "run" && args.includes("--rm")) return this.ok();
    if (a === "update") {
      const x = this.boxes.get(last);
      if (!x) return this.no();
      x.memoryMb = Number(after("--memory").replace("m", ""));
      return this.ok();
    }
    // The console relay's read: labels, running, networks (`console-private.server.ts`).
    if (a === "container" && b === "inspect" && args.includes("--format") && after("--format").includes("{{.State.Running}}")) {
      const x = this.boxes.get(last);
      if (!x) return this.no("Error: No such container: " + last);
      return this.ok(`${JSON.stringify(x.labels)}\t${x.state === "running"}\t${JSON.stringify(Object.fromEntries([...x.networks].map(([n, ip]) => [n, { IPAddress: ip ?? "" }])))}\n`);
    }
    // The image a container was made from, by id (the firewall's image check in docker-provision).
    if (a === "container" && b === "inspect" && args.includes("{{.Image}}")) {
      const x = this.boxes.get(last);
      return x ? this.ok(`${x.image}\n`) : this.no("Error: No such container: " + last);
    }
    if (a === "container" && b === "inspect") return this.boxes.has(last) ? this.ok(JSON.stringify(this.boxes.get(last)!.labels)) : this.no();
    if (a === "inspect") {
      const x = this.boxes.get(last);
      if (!x) return this.no();
      return this.ok(JSON.stringify({ State: { Status: x.state, Running: x.state === "running" }, HostConfig: { Memory: x.memoryMb * 1024 * 1024 }, NetworkSettings: { Networks: Object.fromEntries([...x.networks].map(([n, ip]) => [n, { IPAddress: ip ?? "" }])) } }));
    }
    if (a === "ps") {
      const f = filters();
      const hits = [...this.boxes].filter(([, x]) => f.every(([k, v]) => x.labels[k] === v));
      const label = args.includes("--format") ? /\{\{\.Label "([^"]+)"\}\}/.exec(after("--format"))?.[1] : undefined;
      return this.ok(hits.map(([n, x]) => (label ? (x.labels[label] ?? "") : n)).join("\n"));
    }
    if (a === "exec" && !args.includes("--")) {
      // `docker exec <container> <command…>`: the front proxy's file moves and checks.
      const x = this.boxes.get(b);
      if (!x || x.state !== "running") return this.no("container is not running");
      const [cmd, ...rest] = args.slice(2);
      const paths = rest.filter((p) => p.startsWith("/"));
      if (cmd === "cat") return x.fs.has(paths[0]) ? this.ok(x.fs.get(paths[0])) : this.no("No such file or directory");
      if (cmd === "mv" || cmd === "cp") {
        if (!x.fs.has(paths[0])) return this.no("No such file or directory");
        x.fs.set(paths[1], x.fs.get(paths[0])!);
        if (cmd === "mv") x.fs.delete(paths[0]);
        return this.ok();
      }
      if (cmd === "haproxy") return this.ok();
      return this.no(`fake: unknown exec ${cmd}`);
    }
    if (a === "exec") {
      const name = args[args.indexOf("--") + 1];
      if (!this.boxes.has(name)) return this.no();
      this.execs.push({ name, stdin: String(stdin ?? "") });
      return this.ok(`200 application/json\n${Buffer.from('{"ok":true}').toString("base64")}`);
    }
    return this.no(`fake: unknown command ${args.join(" ")}`);
  }
}

