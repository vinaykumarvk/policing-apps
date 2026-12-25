/** Call taker first, then the newest call version, then AI over word rules over 112's own category. */
export const CATEGORY_ORDER = `(origin = 'CALL_TAKER') DESC, CASE WHEN origin = 'CALL_TAKER' THEN category_id END DESC, source_version DESC,
  array_position(ARRAY['AI', 'RULES', 'SYSTEM_112'], origin), category_id DESC`;
