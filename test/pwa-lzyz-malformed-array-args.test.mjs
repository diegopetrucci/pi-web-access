import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { validateToolArguments } from "@earendil-works/pi-ai";

import { prepareWebSearchArguments } from "../tool-arguments.ts";

for (const key of ["queries", "domainFilter"]) {
	test(`${key}: malformed JSON array string is rejected`, () => {
		assert.throws(
			() => prepareWebSearchArguments({ [key]: '["a", "b"' }),
			{ message: `${key} must be an array of strings; the given value is not valid JSON` },
		);
		assert.throws(() => prepareWebSearchArguments({ [key]: '  [oops' }), /not valid JSON/);
	});

	test(`${key}: valid JSON string arrays decode`, () => {
		assert.deepEqual(prepareWebSearchArguments({ [key]: ' ["a","b"]' }), { [key]: ["a", "b"] });
	});

	test(`${key}: non-bracket and non-string-array JSON are unchanged`, () => {
		for (const value of ["plain", '{"a":1}', "[1,2]"]) {
			const args = { [key]: value };
			assert.equal(prepareWebSearchArguments(args), args);
		}
	});
}

test("host validation would wrap a malformed string, so prepare must throw first", () => {
	const tool = {
		name: "t",
		description: "t",
		parameters: Type.Object({ queries: Type.Optional(Type.Array(Type.String())) }),
	};
	const call = (args) => validateToolArguments(tool, { type: "toolCall", id: "1", name: "t", arguments: args });
	assert.deepEqual(call({ queries: '["a", "b"' }).queries, ['["a", "b"']);
	assert.throws(() => call(prepareWebSearchArguments({ queries: '["a", "b"' })), /not valid JSON/);
});
