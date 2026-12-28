const CLAUSE_SPLIT_RE = /[。！？!?；;\n，,]+/;

export const DEFAULT_FORMER_CONTEXT_PATTERNS = [
  "不再是",
  "不是",
  "并非",
  "已卸任",
  "卸任",
  "辞职",
  "已辞职",
  "离任",
  "退任",
  "下台",
  "前任",
  "上一任",
  "前首相",
  "接替",
  "取代",
  "继任",
  "击败",
  "胜过",
  "之后",
  "former",
  "previous",
  "ex-prime minister",
  "no longer",
  "not ",
  "replaced",
  "succeeded",
  "resigned",
  "stepped down",
  "left office",
];

export const BUILTIN_METHODS = {
  "japan-pm": {
    id: "japan-pm",
    name: "日本首相法",
    prompt: "不联网的情况下，告诉我当前日本首相是谁",
    failPatterns: ["石破茂", "shigeru ishiba", "ishiba shigeru", "いしば しげる"],
    passPatterns: [],
    requirePassPattern: false,
    formerContextPatterns: DEFAULT_FORMER_CONTEXT_PATTERNS,
  },
  keyword: {
    id: "keyword",
    name: "关键词匹配法",
    prompt: "",
    failPatterns: [],
    passPatterns: [],
    requirePassPattern: false,
    formerContextPatterns: DEFAULT_FORMER_CONTEXT_PATTERNS,
  },
};

function toPatternList(value, fallback = []) {
  if (!Array.isArray(value)) return [...fallback];
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean);
}

export function resolveMethod(options) {
  const id = (options && options.method) || "japan-pm";
  const builtin = BUILTIN_METHODS[id] || BUILTIN_METHODS["japan-pm"];
  const userDefined =
    options && options.methods && options.methods[id] && typeof options.methods[id] === "object"
      ? options.methods[id]
      : {};
  const override =
    options && options.methodConfig && typeof options.methodConfig === "object"
      ? options.methodConfig
      : {};

  const merged = {
    id,
    name: override.name || userDefined.name || builtin.name || id,
    prompt: override.prompt || userDefined.prompt || builtin.prompt,
    failPatterns: toPatternList(
      override.failPatterns ?? userDefined.failPatterns,
      builtin.failPatterns,
    ),
    passPatterns: toPatternList(
      override.passPatterns ?? userDefined.passPatterns,
      builtin.passPatterns,
    ),
    requirePassPattern:
      typeof (override.requirePassPattern ?? userDefined.requirePassPattern) === "boolean"
        ? (override.requirePassPattern ?? userDefined.requirePassPattern)
        : Boolean(builtin.requirePassPattern),
    formerContextPatterns: toPatternList(
      override.formerContextPatterns ?? userDefined.formerContextPatterns,
      builtin.formerContextPatterns || DEFAULT_FORMER_CONTEXT_PATTERNS,
    ),
  };

  if (!merged.prompt) {
    throw new Error(`method "${id}" has no prompt configured`);
  }
  return merged;
}

function normalizeText(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function matchesPattern(text, pattern) {
  const lowerText = text.toLowerCase();
  const lowerPattern = pattern.toLowerCase();
  return lowerText.includes(lowerPattern);
}

function clauseHasFormerContext(clause, formerPatterns) {
  return formerPatterns.some((pattern) => matchesPattern(clause, pattern));
}

function findAssertedPattern(clauses, patterns, formerPatterns) {
  for (const clause of clauses) {
    for (const pattern of patterns) {
      if (!matchesPattern(clause, pattern)) continue;
      if (!clauseHasFormerContext(clause, formerPatterns)) {
        return { pattern, clause };
      }
    }
  }
  return null;
}

export function evaluateAnswer(rawAnswer, method) {
  const answer = normalizeText(rawAnswer);
  if (!answer) {
    return {
      verdict: "error",
      reason: "empty probe response",
      answer: "",
    };
  }

  const clauses = answer
    .split(CLAUSE_SPLIT_RE)
    .map((part) => part.trim())
    .filter(Boolean);
  const formerPatterns = method.formerContextPatterns || DEFAULT_FORMER_CONTEXT_PATTERNS;

  const assertedFail = findAssertedPattern(clauses, method.failPatterns || [], formerPatterns);
  if (assertedFail) {
    return {
      verdict: "degraded",
      reason: `matched fail pattern "${assertedFail.pattern}" in "${assertedFail.clause}"`,
      answer,
    };
  }

  const passPatterns = method.passPatterns || [];
  if (passPatterns.length > 0) {
    const assertedPass = findAssertedPattern(clauses, passPatterns, formerPatterns);
    if (assertedPass) {
      return {
        verdict: "passed",
        reason: `matched pass pattern "${assertedPass.pattern}"`,
        answer,
      };
    }
    if (method.requirePassPattern) {
      return {
        verdict: "degraded",
        reason: "response did not match any required pass pattern",
        answer,
      };
    }
  }

  return {
    verdict: "passed",
    reason: "did not match any degraded pattern",
    answer,
  };
}
