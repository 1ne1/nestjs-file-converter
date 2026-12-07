import { backgroundSchema } from './convert-image.dto';

describe('backgroundSchema', () => {
  it.each(['#fff', '#ffffff', '#ffffff80', 'red', 'rgb(1, 2, 3)', ' #fff '])(
    'accepts %s',
    (value) => {
      expect(backgroundSchema.safeParse(value).success).toBe(true);
    },
  );

  it.each(['', 'not a color!', 'url(javascript:1)', '#12', '<b>'])(
    'rejects %s',
    (value) => {
      expect(backgroundSchema.safeParse(value).success).toBe(false);
    },
  );
});
