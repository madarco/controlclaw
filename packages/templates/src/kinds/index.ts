import type { KindName } from "../schema.js";
import { file, line, run } from "./files.js";
import { openclawMcp } from "./mcp.js";
import { openclawConfig, openclawPlugin } from "./openclaw.js";
import { openclawSchedule } from "./schedule.js";
import { controlclawSetting } from "./setting.js";
import { openclawNotes } from "./notes.js";
import { openclawSkill } from "./skill.js";
import type { Kind } from "./types.js";

export const kinds: { [K in KindName]: Kind<K> } = {
  "openclaw.plugin": openclawPlugin,
  "openclaw.config": openclawConfig,
  "openclaw.skill": openclawSkill,
  "openclaw.notes": openclawNotes,
  "openclaw.schedule": openclawSchedule,
  "openclaw.mcp": openclawMcp,
  "controlclaw.setting": controlclawSetting,
  file,
  line,
  run,
};
