import { z } from 'zod';

export const targetImageFormatSchema = z.enum(['png', 'jpeg', 'svg']);

export const qualitySchema = z.coerce.number().int().min(1).max(100);
export const dimensionSchema = z.coerce.number().int().positive();
const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNCTIONAL_COLOR = /^(?:rgb|rgba|hsl|hsla)\(\s*[\d.%\s,/-]+\)$/i;
const NAMED_COLOR = /^[a-z]{3,30}$/i;

/** CSS-style color accepted by sharp: hex, rgb()/hsl() or a color name. */
export const backgroundSchema = z
  .string()
  .trim()
  .refine(
    (value) =>
      HEX_COLOR.test(value) ||
      FUNCTIONAL_COLOR.test(value) ||
      NAMED_COLOR.test(value),
    { message: 'background must be a valid CSS color' },
  );
