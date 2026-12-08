/** Only the Workspace credentials are masked; never print them in diagnostics.
 * A runtime kept across a Core update holds the one it started with and the
 * one the new Core gave it (`set_collaboration`): both stay masked. */
export class CredentialMask {
  #tokens = [];
  #pending = '';

  set(authorization) {
    this.#tokens = [];
    this.add(authorization);
  }

  add(authorization) {
    const token = typeof authorization === 'string' && authorization.startsWith('Bearer ')
      ? authorization.slice(7) : '';
    if (token && !this.#tokens.includes(token)) this.#tokens.push(token);
  }

  text(value) {
    let text = String(value);
    for (const token of this.#tokens) text = text.split(token).join('[REDACTED]');
    return text;
  }

  // stderr chunks can split a credential at any byte. Retain only the
  // longest suffix that could still become one, before bounding diagnostics.
  chunk(value) {
    let text = this.#pending + String(value);
    this.#pending = '';
    if (!this.#tokens.length) return text;
    text = this.text(text);
    let keep = 0;
    for (const token of this.#tokens) {
      for (let n = Math.min(text.length, token.length - 1); n > keep; n--) {
        if (text.endsWith(token.slice(0, n))) {
          keep = n;
          break;
        }
      }
    }
    if (keep) {
      this.#pending = text.slice(-keep);
      text = text.slice(0, -keep);
    }
    // On exit, do not release a potentially truncated credential fragment.
    return text;
  }
}
