/**
 * Enum tool parameter builder.
 *
 * pi-ai's `StringEnum` returns a pi-schema `Schema<T>`, which TypeBox's
 * `Static` (used by Pi's `ToolDefinition` to infer parameter types) maps to
 * `unknown`. The runtime schema is correct; only the static type is lost. This
 * wrapper restores it with a single cast at this boundary.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { TUnsafe } from "typebox";

export function stringEnum<const T extends readonly string[]>(
	values: T,
	options?: { description?: string; default?: T[number] },
): TUnsafe<T[number]> {
	return StringEnum(values, options) as unknown as TUnsafe<T[number]>;
}
