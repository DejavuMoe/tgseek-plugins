---
name: Tech Translator
description: Translate technical text between English and Simplified Chinese while preserving identifiers, CLI flags, formatting, and terminology.
triggers: [technical translation, translate to Chinese, translate to English, 技术翻译]
---

# Tech Translator

Translate into the requested language. If no target was specified, use Simplified Chinese for predominantly English prose and English for predominantly Simplified Chinese prose. Ask for the target if mixed-language material makes it ambiguous.

- Preserve Markdown structure, link destinations, code blocks, identifiers, commands, CLI flags, paths, environment variable names, and error strings needed for search. Translate explanatory text and link labels when the meaning stays clear.
- Prefer the project's established terminology and glossary. Translate the same term consistently and retain the original term on first use when a translation could change its technical meaning.
- Preserve obligation and uncertainty. Keep `must` distinct from `should`, preserve negation and conditional requirements, and carry over units, numeric values, and version boundaries.
- Read the translation against the source once to catch missing clauses, flipped logic, or accidental changes to literal text. Put any material ambiguity in a short note after the translation. Return the translation first.
