// Shell command-position matcher, ported 2026-12-13 from the personal
// gh-pr-edit-workaround guard. Blanks quoted data and heredoc bodies, then
// finds commands only where they would actually execute.

const WRAPPERS = new Set([
	"sudo",
	"doas",
	"env",
	"time",
	"nohup",
	"command",
	"exec",
	"nice",
	"ionice",
	"timeout",
	"xargs",
	"watch",
]);

/** Keywords after which the NEXT word IS a command. */
const CMD_KEYWORDS = new Set([
	"if",
	"while",
	"until",
	"then",
	"else",
	"elif",
	"do",
	"{",
]);

/** Keywords that do NOT command-follow (loop variable, case word, list). */
const NOCMD_KEYWORDS = new Set(["for", "case", "in", "fi", "done", "esac", ")", "}"]);

export interface CmdOccurrence {
	/** The command token as it appeared (may include a path prefix). */
	name: string;
	/** Remaining tokens of that command line, space-joined (may be empty). */
	rest: string;
}

/**
 * Blank out data regions (quoted strings, heredoc bodies) of a shell
 * one-liner. Returns a string of identical length where data characters
 * (including the quote characters themselves) are spaces and all active
 * code is preserved.
 */
export function maskData(command: string): string {
	const out: string[] = command.split("");
	const n = command.length;

	/** Replace [i, j) with spaces in-place. */
	const blank = (i: number, j: number) => {
		for (let k = i; k < j && k < n; k++) out[k] = " ";
	};

	/**
	 * Like blank, but preserves newlines: heredoc bodies span multiple lines
	 * and the line structure must survive so that code on the line after the
	 * terminator stays at command position.
	 */
	const blankLines = (i: number, j: number) => {
		for (let k = i; k < j && k < n; k++) {
			if (out[k] !== "\n") out[k] = " ";
		}
	};

	/**
	 * Parse a top-level command context over [start, end), blanking data.
	 * `end` is exclusive; parsing stops at `end` (the first character at
	 * `end` is expected to be the closer of the enclosing substitution,
	 * or n for the outermost context).
	 */
	const maskTop = (start: number, end: number): void => {
		let i = start;
		while (i < end) {
			const c = command[i];

			// Backslash escape (not inside single quotes — those never
			// escape). Blank the escaped character so it cannot start a
			// quote or heredoc later.
			if (c === "\\") {
				out[i] = " ";
				if (i + 1 < end) out[i + 1] = " ";
				i += 2;
				continue;
			}

			// Single-quoted string: literal until the next ' (no escapes).
			if (c === "'") {
				let j = i + 1;
				while (j < end && command[j] !== "'") j++;
				blank(i, Math.min(j + 1, end));
				i = j + 1;
				continue;
			}

			// Double-quoted string: $() and backticks inside are ACTIVE.
			if (c === '"') {
				blank(i, i + 1);
				i++;
				while (i < end) {
					const d = command[i];
					if (d === "\\" && i + 1 < end) {
						blank(i, i + 2);
						i += 2;
						continue;
					}
					if (d === '"') {
						blank(i, i + 1);
						i++;
						break;
					}
					if (d === "$" && command[i + 1] === "(") {
						// Active substitution inside double quotes.
						const close = findDollarParenClose(i + 1, end);
						i += 2;
						maskTop(i, close);
						blank(close, close + 1); // the )
						i = close + 1;
						continue;
					}
					if (d === "`") {
						const close = findBacktickClose(i + 1, end);
						blank(i, i + 1);
						i++;
						maskTop(i, close);
						blank(close, close + 1);
						i = close + 1;
						continue;
					}
					blank(i, i + 1);
					i++;
				}
				continue;
			}

			// Backtick command substitution: contents are active code.
			if (c === "`") {
				const close = findBacktickClose(i + 1, end);
				blank(i, i + 1);
				i++;
				maskTop(i, close);
				blank(close, close + 1);
				i = close + 1;
				continue;
			}

			// $ command substitution: contents are active code.
			if (c === "$" && command[i + 1] === "(") {
				const close = findDollarParenClose(i + 1, end);
				i += 2;
				maskTop(i, close);
				blank(close, close + 1);
				i = close + 1;
				continue;
			}

			// Here-doc / here-string: mask the delimiter and the body up to
			// the line that equals the delimiter (heredocs only; here-strings
			// mask to end of line). Recognised at this (code) level only —
			// if we cannot parse one, we keep the text as code (fail closed).
			if (c === "<" && command[i + 1] === "<") {
				const triple = command[i + 2] === "<";
				let j = i + (triple ? 3 : 2);
				// Delimiter: optional quotes, then the word.
				let q: string | null = null;
				if (command[j] === "'" || command[j] === '"') {
					q = command[j];
					j++;
				}
				const dStart = j;
				while (j < n && !/\s/.test(command[j])) j++;
				let delimRaw = command.slice(dStart, j);
				if (q && delimRaw.endsWith(q)) delimRaw = delimRaw.slice(0, -1);
				if (delimRaw.length > 0) {
					const delim = delimRaw;
					if (triple) {
						// Here-string: mask the operator and its argument (quoted
						// or bare), but NOT the rest of the line — code after the
						// here-string must stay visible.
						let argEnd = j;
						if (q) {
							// Re-scan: dStart..j was the inner text; find closing quote.
							let t = dStart;
							while (t < n && command[t] !== q) t++;
							argEnd = Math.min(t + 1, n);
						}
						blank(i, argEnd);
						i = argEnd;
					} else {
						// Heredoc body starts on the NEXT line.
						const nl = command.indexOf("\n", j);
						if (nl !== -1) {
							const stripped = command.slice(nl + 1).startsWith("\t");
							let k = nl + 1;
							while (k < n) {
								const lineStart = k;
								const lineEnd = command.indexOf("\n", k);
								const lineRaw =
									lineEnd === -1
										? command.slice(lineStart)
										: command.slice(lineStart, lineEnd);
								const line = stripped ? lineRaw.replace(/^\t+/, "") : lineRaw;
								if (line === delim) {
									k = lineEnd === -1 ? n : lineEnd + 1;
									break;
								}
								k = lineEnd === -1 ? n : lineEnd + 1;
							}
							// Blank the operator, the rest of the delimiter line, and
							// the body — keeping newlines so later lines still start
							// at command position.
							blankLines(i, k);
							i = k;
						} else {
							blank(i, n);
							i = n;
						}
						continue;
					}
				}
				// Unrecognised here-doc form: keep as code (fail closed).
				i += 1;
				continue;
			}

			i++;
		}
	};

	/** Index of the `)` closing the `$(` whose `(` is at index `openParen`, or end. */
	const findDollarParenClose = (openParen: number, end: number): number => {
		let depth = 1;
		let i = openParen + 1;
		while (i < end && depth > 0) {
			const d = command[i];
			if (d === "\\" && i + 1 < end) {
				i += 2;
				continue;
			}
			if (d === "'") {
				let j = i + 1;
				while (j < end && command[j] !== "'") j++;
				i = j + 1;
				continue;
			}
			if (d === '"') {
				let j = i + 1;
				while (j < end) {
					if (command[j] === "\\" && j + 1 < end) j += 2;
					else if (command[j] === '"') {
						j++;
						break;
					} else j++;
				}
				i = j;
				continue;
			}
			if (d === "$" && command[i + 1] === "(") {
				depth++;
				i += 2;
				continue;
			}
			if (d === "(") {
				// Subshell paren also balances here.
				depth++;
				i++;
				continue;
			}
			if (d === ")") {
				depth--;
				i++;
				continue;
			}
			if (d === "`") {
				const close = findBacktickClose(i + 1, end);
				i = close + 1;
				continue;
			}
			i++;
		}
		return Math.min(i, end);
	};

	/** Index of the backtick closing the one that opened before `start`. */
	const findBacktickClose = (start: number, end: number): number => {
		let i = start;
		while (i < end) {
			const d = command[i];
			if (d === "\\" && i + 1 < end) {
				i += 2;
				continue;
			}
			if (d === "'") {
				let j = i + 1;
				while (j < end && command[j] !== "'") j++;
				i = j + 1;
				continue;
			}
			if (d === '"') {
				let j = i + 1;
				while (j < end) {
					if (command[j] === "\\" && j + 1 < end) j += 2;
					else if (command[j] === '"') {
						j++;
						break;
					} else j++;
				}
				i = j;
				continue;
			}
			if (d === "$" && command[i + 1] === "(") {
				i = findDollarParenClose(i + 1, end);
				continue;
			}
			if (d === "`") return i;
			i++;
		}
		return end;
	};


	maskTop(0, n);
	return out.join("");
}

/**
 * Find occurrences of `name` at a command position in a masked command
 * string (output of `maskData`, or a plain string). Each occurrence
 * carries the remaining tokens of its command line for subcommand checks.
 */
export function findCommands(masked: string, name: string): CmdOccurrence[] {
	const results: CmdOccurrence[] = [];
	const n = masked.length;
	let i = 0;
	let expectCmd = true;
	let skipNext = false; // after `timeout`: skip the duration word

	const isName = (token: string): boolean =>
		token === name || token.endsWith("/" + name);

	while (i < n) {
		const c = masked[i];

		// Separators re-arm command position.
		if (c === ";" || c === "&" || c === "|" || c === "\n") {
			expectCmd = true;
			skipNext = false;
			i++;
			continue;
		}

		// $( starts a command context; ) ends it (back into an argument).
		if (c === "$" && masked[i + 1] === "(") {
			expectCmd = true;
			skipNext = false;
			i += 2;
			continue;
		}
		if (c === ")") {
			expectCmd = false;
			i++;
			continue;
		}
		// ( subshell / grouping: contents start at command position.
		if (c === "(") {
			expectCmd = true;
			i++;
			continue;
		}

		// Whitespace.
		if (/\s/.test(c)) {
			i++;
			continue;
		}

		// Read the next token.
		const start = i;
		while (i < n && !/\s/.test(masked[i]) && ";&|\n".includes(masked[i]) === false) {
			// Stop at top-level separators and $( boundaries as well.
			if (masked[i] === "$" && masked[i + 1] === "(") break;
			i++;
		}
		const token = masked.slice(start, i);

		if (!token) continue;

		if (expectCmd) {
			// Duration word after `timeout`: consumed, still at command position.
			if (skipNext) {
				skipNext = false;
				continue;
			}
			// Env assignment prefix: stays at command position.
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
				continue;
			}
			// Control keywords.
			if (CMD_KEYWORDS.has(token)) continue; // next word is a command
			if (NOCMD_KEYWORDS.has(token)) {
				expectCmd = false;
				continue;
			}
			// Wrappers: the real command name follows.
			if (WRAPPERS.has(token)) {
				if (token === "timeout") skipNext = true;
				continue;
			}
			// A real command position.
			if (isName(token)) {
				// Collect remaining tokens of this command line.
				const restStart = i;
				let j = i;
				while (j < n && !";&|\n".includes(masked[j]) && !(masked[j] === "$" && masked[j + 1] === "(")) {
					j++;
				}
				results.push({
					name: token,
					rest: masked.slice(restStart, j).trim(),
				});
			}
			expectCmd = false;
		}
		// Otherwise: an argument — no state change.
	}

	return results;
}

/**
 * Convenience: does `name` appear at a command position?
 */
export function hasCommandAtPosition(command: string, name: string): boolean {
	return findCommands(maskData(command), name).length > 0;
}
/** The wrapper's invocation shape, quoted verbatim by bin/gh-pr-patch.sh --dry-run. */
