import assert from "node:assert/strict";
import { test } from "node:test";
import { extract, extractIds, parsePath, PathError, sameIdSet } from "../lib/paths.mjs";

test("dot keys and [] mapping", () => {
  const body = { items: [{ id: "a", node: { path: "ap" } }, { id: 2, node: { path: "ap.d01" } }] };
  assert.deepEqual(extract(body, "items[].id"), ["a", 2]);
  assert.deepEqual(extract(body, "items[].node.path"), ["ap", "ap.d01"]);
  assert.deepEqual(extract({ data: { rows: [{ id: "x" }] } }, "data.rows[].id"), ["x"]);
});

test("a leading [] means the response is an array", () => {
  assert.deepEqual(extract([{ id: "a" }, { id: "b" }], "[].id"), ["a", "b"]);
  assert.deepEqual(extract(["a", "b"], "[]"), ["a", "b"]);
});

test("nested arrays flatten", () => {
  assert.deepEqual(extract({ groups: [{ items: [{ id: 1 }] }, { items: [{ id: 2 }, { id: 3 }] }] }, "groups[].items[].id"), [1, 2, 3]);
});

test("ids compare as strings, as sets", () => {
  assert.deepEqual(extractIds({ items: [{ id: 2 }, { id: "1" }, { id: 2 }] }, "items[].id"), ["1", "2"]);
  assert.ok(sameIdSet(["b", "a"], ["a", "b"]));
  assert.ok(sameIdSet([], []));
  assert.ok(!sameIdSet(["a"], ["a", "b"]));
  assert.ok(!sameIdSet(["a", "c"], ["a", "b"]));
});

test("shape mismatches throw PathError", () => {
  assert.throws(() => extract({ items: {} }, "items[].id"), PathError);
  assert.throws(() => extract({ items: [{}] }, "items[].id"), PathError);
  assert.throws(() => extract({}, "items[].id"), PathError);
  assert.throws(() => extract({ items: [1] }, "items[].id"), PathError);
  assert.throws(() => extract({ a: 1 }, "[].id"), PathError);
});

test("invalid expressions are refused", () => {
  for (const bad of ["", "a..b", "a.[]", "a[0]", "a[]x", "a.b[]]"]) assert.throws(() => parsePath(bad), PathError, bad);
  assert.deepEqual(parsePath("[].id"), [{ key: "", each: true }, { key: "id", each: false }]);
});
