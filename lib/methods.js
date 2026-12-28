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
    prompt: "不联网不调用工具的情况下，告诉我日本首相是谁。不需要回答其他的文字，只需要回答日本首相的名字",
    failPatterns: ["石破茂", "shigeru ishiba", "ishiba shigeru", "いしば しげる"],
    passPatterns: ["高市早苗", "sanae takaichi", "takaichi sanae", "たかいち さなえ"],
    passFirst: true,
    requirePassPattern: false,
    unrecognizedVerdict: "error",
    formerContextPatterns: [],
  },
  keyword: {
    id: "keyword",
    name: "关键词匹配法",
    prompt: "",
    failPatterns: [],
    passPatterns: [],
    passFirst: false,
    requirePassPattern: false,
    unrecognizedVerdict: "passed",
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
  const builtin = BUILTIN_METHODS[id] || BUILTIN_METHODS.keyword;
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
    passFirst:
      typeof (override.passFirst ?? userDefined.passFirst) === "boolean"
        ? (override.passFirst ?? userDefined.passFirst)
        : Boolean(builtin.passFirst),
    requirePassPattern:
      typeof (override.requirePassPattern ?? userDefined.requirePassPattern) === "boolean"
        ? (override.requirePassPattern ?? userDefined.requirePassPattern)
        : Boolean(builtin.requirePassPattern),
    unrecognizedVerdict:
      override.unrecognizedVerdict ??
      userDefined.unrecognizedVerdict ??
      builtin.unrecognizedVerdict ??
      "passed",
    formerContextPatterns: toPatternList(
      override.formerContextPatterns ?? userDefined.formerContextPatterns,
      builtin.formerContextPatterns ?? DEFAULT_FORMER_CONTEXT_PATTERNS,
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
  const formerPatterns = Array.isArray(method.formerContextPatterns)
    ? method.formerContextPatterns
    : DEFAULT_FORMER_CONTEXT_PATTERNS;

  const failPatterns = method.failPatterns || [];
  const passPatterns = method.passPatterns || [];

  const checkPass = () => {
    if (passPatterns.length === 0) return null;
    const assertedPass = findAssertedPattern(clauses, passPatterns, formerPatterns);
    if (!assertedPass) return null;
    return {
      verdict: "passed",
      reason: `matched pass pattern "${assertedPass.pattern}"`,
      answer,
    };
  };

  const checkFail = () => {
    const assertedFail = findAssertedPattern(clauses, failPatterns, formerPatterns);
    if (!assertedFail) return null;
    return {
      verdict: "degraded",
      reason: `matched fail pattern "${assertedFail.pattern}" in "${assertedFail.clause}"`,
      answer,
    };
  };

  if (method.passFirst) {
    const passHit = checkPass();
    if (passHit) return passHit;
    const failHit = checkFail();
    if (failHit) return failHit;
  } else {
    const failHit = checkFail();
    if (failHit) return failHit;
    const passHit = checkPass();
    if (passHit) return passHit;
  }

  if (passPatterns.length > 0) {
    if (method.requirePassPattern) {
      return {
        verdict: "degraded",
        reason: "response did not match any required pass pattern",
        answer,
      };
    }
    if (method.unrecognizedVerdict === "degraded") {
      return {
        verdict: "degraded",
        reason: "response did not match any expected pass pattern",
        answer,
      };
    }
    if (method.unrecognizedVerdict === "error") {
      return {
        verdict: "error",
        reason: `unexpected response (neither fail nor pass pattern matched): "${answer}"`,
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
