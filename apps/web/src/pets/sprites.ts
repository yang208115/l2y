import type { AgentKind } from '@l2y/shared';
import {
  CHARACTER_SPRITES,
  drawCharacter,
  validateCharacterSprites,
  type CharacterSprite,
} from './characters.js';

export type BuiltinPetSpeciesId = keyof typeof CHARACTER_SPRITES;

export type PetPose = 'idle' | 'walk' | 'work' | 'alert' | 'happy' | 'sleep' | 'drag';

export interface BuiltinPetSpecies {
  id: BuiltinPetSpeciesId;
  name: string;
  subtitle: string;
  tagline: string;
  accentColor: string;
  defaultAgent?: AgentKind;
  chatLines: ReadonlyArray<string>;
  petLines: ReadonlyArray<string>;
  tossLines: ReadonlyArray<string>;
}

export const BALL_GRID_SIZE = 12;

type Palette = Readonly<Record<string, string>>;
type SpriteGrid = readonly string[];

export type SpriteDefinition = CharacterSprite;

export const BUILTIN_SPECIES: ReadonlyArray<BuiltinPetSpecies> = [
  {
    id: 'shiori',
    name: '栞',
    subtitle: 'l2y 看板娘',
    tagline: '页间中枢的见习管理员，替未完的分支夹好书签',
    accentColor: '#8ec7e8',
    chatLines: [
      '这一页的进度，我替你夹好书签了。',
      '有新想法的话，夹在旁页记一下？',
      '先喝口热的，不急着马上合稿。',
    ],
    petLines: [
      '嗯……帽子要歪了。',
      '谢谢，那我也帮你盯着这间房。',
      '发夹没弄乱吧？',
    ],
    tossLines: [
      '呀，书签差点飞出去！',
      '这边也能看见大家的进度。',
    ],
  },
  {
    id: 'furina',
    name: '芙宁娜',
    subtitle: '原神',
    tagline: '枫丹的舞台明星，谢幕后想吃一块小蛋糕',
    accentColor: '#4d87ed',
    chatLines: ['灯光，乐队，准备好了吗？', '今天的甜点留一份给我！', '这次换我坐在观众席吧。'],
    petLines: ['哼哼，掌声再响一点！', '小心我的礼帽呀！', '要一起喝下午茶吗？'],
    tossLines: ['好一个华丽的转场！', '这边的视野正好！'],
  },
  {
    id: 'citlali',
    name: '茜特菈莉',
    subtitle: '原神',
    tagline: '烟谜主的黑曜石奶奶，枕头下藏着轻小说',
    accentColor: '#cb79da',
    chatLines: ['就再看一章……', '我的枕头跑哪去了？', '今晚的星星很适合占卜。'],
    petLines: ['别、别揉了！', '咳，叫我茜特菈莉就行。', '手怎么这么凉？'],
    tossLines: ['哎，书签掉了！', '换个地方接着读。'],
  },
  {
    id: 'ema',
    name: '樱羽艾玛',
    subtitle: '魔法少女的魔女审判',
    tagline: '把樱花别在帽檐，想和大家一起回家',
    accentColor: '#ef889e',
    chatLines: ['大家都到齐了吗？', '一定还有别的办法。', '我会好好听你说的。'],
    petLines: ['嘿嘿，安心多了。', '给你一片樱花！', '能再陪我一会儿吗？'],
    tossLines: ['呀，帽子要飞了！', '接住我呀！'],
  },
  {
    id: 'sherry',
    name: '橘雪莉',
    subtitle: '魔法少女的魔女审判',
    tagline: '带着放大镜的小侦探，连一个脚印也不放过',
    accentColor: '#559ae1',
    chatLines: ['线索就藏在细节里！', '让我重新整理一下证词。', '嗯？这里有个矛盾。'],
    petLines: ['找到我的助手了！', '侦探帽要歪了啦。', '这枚指纹我记住了！'],
    tossLines: ['换个角度找证据！', '现场勘查开始！'],
  },
  {
    id: 'fritia',
    name: '芙提雅',
    subtitle: '尘白禁区',
    tagline: '热衷实验的芙提雅老师，胸前亮着一团小太阳',
    accentColor: '#ff8b41',
    chatLines: ['分析员，来看看新数据！', '下课前还有个小实验。', '温度刚刚好！'],
    petLines: ['老师可没让你摸头！', '唔，温度升高了。', '今天给你加两分！'],
    tossLines: ['记录一下落点！', '实验场地变更！'],
  },
  {
    id: 'nanally',
    name: '娜娜莉',
    subtitle: '异环',
    tagline: '红发兽耳配圆框眼镜，今天也在物色新生意',
    accentColor: '#ee4164',
    chatLines: ['古董店开张啦！', '这笔委托就交给我！', '我听见好消息了！'],
    petLines: ['耳朵很灵的啦！', '眼镜歪啦，帮我扶一下！', '这次算友情价！'],
    tossLines: ['出发，去接委托！', '这儿适合开分店！'],
  },
  {
    id: 'lacrimosa',
    name: '安魂曲',
    subtitle: '异环',
    tagline: '黑白双色发，抱着外套悄悄打个盹',
    accentColor: '#acbbef',
    chatLines: ['我没睡……在听呢。', '可以再安静一点吗？', '梦里好像听见了歌。'],
    petLines: ['嗯……好暖。', '再五分钟就好。', '嘘，小声点。'],
    tossLines: ['嗯？已经到了吗？', '这里也能睡……'],
  },
  {
    id: 'saki',
    name: '天马咲希',
    subtitle: '世界计划',
    tagline: 'Leo/need 的键盘手，双马尾跟着节拍摇摆',
    accentColor: '#f4b644',
    chatLines: ['今天也要一起练团！', '刚想到一段超棒的旋律！', '一、二、三、四！'],
    petLines: ['这首曲子送给你！', '来，击个掌！', '嘿嘿，充满电啦！'],
    tossLines: ['换我上台啦！', '这个位置看得见大家！'],
  },
];

export const BUILTIN_SPECIES_MAP = Object.fromEntries(
  BUILTIN_SPECIES.map((species) => [species.id, species]),
) as Readonly<Record<BuiltinPetSpeciesId, BuiltinPetSpecies>>;

export const SPRITE_DEFINITIONS: Readonly<Record<BuiltinPetSpeciesId, SpriteDefinition>> =
  CHARACTER_SPRITES;

export function isBuiltinSpeciesId(value: unknown): value is BuiltinPetSpeciesId {
  return typeof value === 'string' && Object.hasOwn(SPRITE_DEFINITIONS, value);
}

export function isSticker(speciesId: string): boolean {
  return isBuiltinSpeciesId(speciesId) && 'tile' in SPRITE_DEFINITIONS[speciesId];
}

export function spriteFrameMs(speciesId: string, pose: PetPose, frame: number, preview = false): number {
  // All character sprites use frame[1] on idle as a short natural eye blink.
  if (Object.hasOwn(CHARACTER_SPRITES, speciesId) && pose === 'idle') {
    return frame === 0 ? 2600 : 140;
  }
  const fast = pose === 'walk' || pose === 'work' || pose === 'happy';
  if (preview) return fast ? 320 : 620;
  return fast ? 240 : 560;
}

export function drawBuiltinPetToCanvas(
  ctx: CanvasRenderingContext2D,
  speciesId: BuiltinPetSpeciesId,
  pose: PetPose,
  frame: number,
): void {
  const def = SPRITE_DEFINITIONS[speciesId];
  const frameIndex = Math.abs(frame) % 2;
  ctx.imageSmoothingEnabled = false;
  drawCharacter(ctx, 'tile' in def ? def.tile : def.poses[pose][frameIndex]);
}

const BALL_PALETTE: Palette = {
  o: '#33251e',
  h: '#fff3e2',
  r: '#e27d52',
  d: '#b85130',
  y: '#f7c867',
};

const BALL_GRID: SpriteGrid = [
  '...oooooo...',
  '..ohhhrrro..',
  '.ohhhrrrrro.',
  '.ohrrryyydo.',
  'ohrrryyydddo',
  'orrrryyddddo',
  'orrrddddyddo',
  'orrddddddydo',
  '.ordddddydo.',
  '.oddddddddo.',
  '..oddddddo..',
  '...oooooo...',
];

/**
 * Draws a crisp 12x12 shaded pixel toy ball onto a 12x12 canvas.
 */
export function drawPixelBallToCanvas(ctx: CanvasRenderingContext2D): void {
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, BALL_GRID_SIZE, BALL_GRID_SIZE);
  for (let y = 0; y < BALL_GRID_SIZE; y++) {
    const row = BALL_GRID[y];
    for (let x = 0; x < BALL_GRID_SIZE; x++) {
      const ch = row[x];
      if (!ch || ch === '.') continue;
      const color = BALL_PALETTE[ch];
      if (!color) continue;
      ctx.fillStyle = color;
      ctx.fillRect(x, y, 1, 1);
    }
  }
}

export function validateAllBuiltinSprites(): string[] {
  const issues = validateCharacterSprites();
  const ids = new Set<BuiltinPetSpeciesId>();

  for (const { id } of BUILTIN_SPECIES) {
    if (ids.has(id)) issues.push(`Duplicate species: ${id}`);
    ids.add(id);
  }
  for (const id of Object.keys(SPRITE_DEFINITIONS)) {
    if (!Object.hasOwn(BUILTIN_SPECIES_MAP, id)) issues.push(`Missing gallery entry: ${id}`);
  }

  if (BALL_GRID.length !== BALL_GRID_SIZE) {
    issues.push(`BALL_GRID has ${BALL_GRID.length} rows (expected ${BALL_GRID_SIZE})`);
  }
  BALL_GRID.forEach((row, y) => {
    if (row.length !== BALL_GRID_SIZE) {
      issues.push(`BALL_GRID row ${y} has length ${row.length} (expected ${BALL_GRID_SIZE})`);
    }
    for (let x = 0; x < row.length; x++) {
      const ch = row[x];
      if (ch !== '.' && !BALL_PALETTE[ch]) {
        issues.push(`BALL_GRID (${x},${y}) uses unknown color key '${ch}'`);
      }
    }
  });

  return issues;
}
