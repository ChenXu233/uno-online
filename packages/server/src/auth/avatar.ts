const TARGET_SIZE = 256;
const WEBP_QUALITY = 80;
const MAX_INPUT_LENGTH = 10 * 1024 * 1024;

// sharp pulls in a native libvips binding. Importing it at module scope keeps
// that binding resident for the whole process even when nobody ever uploads an
// avatar, so the module is imported on first use and cached as a promise.
// sharp@0.35 maps the `import` condition to a real ESM build whose only export
// is `export default sharp`, so the factory lives on `module.default`; the
// runtime guard also tolerates the CommonJS interop shape.
type SharpModule = typeof import('sharp');
type SharpFactory = SharpModule['default'];

let sharpRuntime: Promise<SharpFactory> | null = null;

function loadSharp(): Promise<SharpFactory> {
  sharpRuntime ??= import('sharp').then(
    module => {
      const factory = module.default;
      if (typeof factory !== 'function') {
        throw new AvatarError('头像处理组件不可用');
      }
      return factory;
    },
    () => {
      // A missing or broken native binding is a deployment problem, not an
      // invalid avatar: surface it as a distinguishable AvatarError instead of
      // letting the import rejection escape as an unhandled failure.
      throw new AvatarError('头像处理组件不可用');
    },
  );
  return sharpRuntime;
}

export async function processAvatar(dataUrl: string): Promise<string> {
  if (dataUrl.length > MAX_INPUT_LENGTH) {
    throw new AvatarError('头像数据过大');
  }

  const match = dataUrl.match(/^data:image\/[^;]+;base64,(.+)$/);
  if (!match?.[1]) {
    throw new AvatarError('头像格式无效');
  }

  const buffer = Buffer.from(match[1], 'base64');
  const sharp = await loadSharp();

  let output: Buffer;
  try {
    output = await sharp(buffer, { animated: false })
      .resize(TARGET_SIZE, TARGET_SIZE, { fit: 'cover' })
      .webp({ quality: WEBP_QUALITY })
      .toBuffer();
  } catch {
    throw new AvatarError('头像图片无法解析');
  }

  return `data:image/webp;base64,${output.toString('base64')}`;
}

export class AvatarError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AvatarError';
  }
}
