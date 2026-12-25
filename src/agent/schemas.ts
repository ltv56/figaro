import { z } from 'zod';

// Strictly no price fields in either AI schema (Invariant 5)

export const ExtractedLineSchema = z
  .object({
    raw_text: z.string().trim().min(1),
    product_query: z.string().trim().min(1).nullable().optional(),
    qty: z.number().int().positive().nullable().catch(null),
    unit: z.string().trim().min(1).nullable().catch(null),
    same_as_last_order: z.boolean().default(false),
    operation: z.enum(['add', 'update', 'remove']).optional(),
    target_line_no: z.number().int().positive().nullable().optional(),
  })
  .superRefine((line, ctx) => {
    if (
      line.operation !== 'remove' &&
      (!line.product_query || line.product_query.trim().length === 0)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['product_query'],
        message: 'product_query is required unless operation is remove',
      });
    }
  });

export const ExtractOrderSchema = z.object({
  intent: z.enum(['order', 'non_order', 'modify_or_cancel']),
  lines: z.array(ExtractedLineSchema).default([]),
});

export type ExtractOrderOutput = z.infer<typeof ExtractOrderSchema>;

export function buildSelectCandidatesSchema(
  allowedIdsByLineNo: Map<number, ReadonlySet<string>>,
) {
  return z
    .object({
      selections: z.array(
        z.object({
          line_no: z.number().int().positive(),
          selected_product_id: z.string().nullable(),
        }),
      ),
    })
    .superRefine((data, ctx) => {
      const seen = new Set<number>();
      for (let i = 0; i < data.selections.length; i++) {
        const item = data.selections[i]!;
        const allowed = allowedIdsByLineNo.get(item.line_no);
        if (!allowed) {
          ctx.addIssue({
            code: 'custom',
            path: ['selections', i, 'line_no'],
            message: `Unexpected line_no: ${item.line_no}`,
          });
          continue;
        }
        if (seen.has(item.line_no)) {
          ctx.addIssue({
            code: 'custom',
            path: ['selections', i, 'line_no'],
            message: `Duplicate line_no: ${item.line_no}`,
          });
          continue;
        }
        seen.add(item.line_no);

        if (
          item.selected_product_id !== null &&
          !allowed.has(item.selected_product_id)
        ) {
          ctx.addIssue({
            code: 'custom',
            path: ['selections', i, 'selected_product_id'],
            message: `Product id ${item.selected_product_id} is not in candidate list for line ${item.line_no}`,
          });
        }
      }

      for (const expectedLineNo of allowedIdsByLineNo.keys()) {
        if (!seen.has(expectedLineNo)) {
          ctx.addIssue({
            code: 'custom',
            path: ['selections'],
            message: `Missing selection for line_no ${expectedLineNo}`,
          });
        }
      }
    });
}
