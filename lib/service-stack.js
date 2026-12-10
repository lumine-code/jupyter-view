module.exports = class ServiceStack {
  #edges = [];

  get current() {
    return this.#edges.at(-1) ?? null;
  }

  add(edge) {
    this.#edges.push(edge);
  }

  delete(edge) {
    const index = this.#edges.indexOf(edge);
    if (index !== -1) this.#edges.splice(index, 1);
  }

  clear() {
    this.#edges.length = 0;
  }
};
