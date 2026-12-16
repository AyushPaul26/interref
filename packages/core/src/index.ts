export { commentSpans, findRefs, valueStartAt } from "./comments.js";
export type { Span } from "./comments.js";
export {
  checkRef,
  checkText,
  editDistance,
  nestedHeadingMessage,
  scanRepo,
  similarPaths,
  similarSlugs,
  topLevelSlugs,
} from "./check.js";
export type { CheckOptions, RefRecord, RepoScan, ResolvedTarget, Status } from "./check.js";
export { CONFIG_FILES, ConfigError, DEFAULT_CONFIG, excluder, globToRegExp, loadConfig, parseConfig } from "./config.js";
export type { Config, RenderRule, RuleSetting } from "./config.js";
export { graphView, RefGraph } from "./graph.js";
export type { GraphEdge, GraphNode, GraphView } from "./graph.js";
export { displayPath, toDot, toDrawio, toMermaid } from "./render.js";
export type { DrawioOptions } from "./render.js";
export { extractHeadings, isMarkdownPath, renderHeadingText, Slugger, slugify } from "./markdown.js";
export type { Heading } from "./markdown.js";
export { findRepoRoot, GitError, readTextFromDisk, RenderError, renderWithCommand, shownCommand, Repo } from "./repo.js";
export type { EntryKind, Renderer, TextReader } from "./repo.js";
export { encodeRefPath, formatRef, parseFragment, resolveTarget, RULE_SEVERITY, RULES_OFF_BY_DEFAULT } from "./resolve.js";
export type { HeadingFragment, PathStyle, Problem, Result, RuleId, Severity, Target } from "./resolve.js";
export { sectionLines } from "./stamp.js";
export { DEFAULT_PROTOCOLS, LineIndex, protocolPattern, scanRefs } from "./syntax.js";
export type { RefMatch } from "./syntax.js";
