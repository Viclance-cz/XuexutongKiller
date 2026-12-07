import { afterEach, describe, expect, test } from 'bun:test';
import { resolveAdapterForUrl } from '../src/adapters';
import { detectEncryptedFont, queryWithHotPatch } from '../src/adapters/baseAdapter';
import {
  evaluateAttachmentElement,
  evaluateChaoxingBadgeElements,
  extractChaoxingOptionsFromContainer,
  isChaoxingStudyUrl,
} from '../src/adapters/chaoxingAdapter';
import { isUnipusDiscussionText, isUnipusStudyUrl } from '../src/adapters/unipusAdapter';
import { STORAGE_KEYS } from '../src/types/contracts';

function makeMockElement(opts: {
  id?: string;
  classes?: string[];
  textContent?: string;
  hasCxSecretChild?: boolean;
}): Element {
  const classSet = new Set(opts.classes ?? []);
  return {
    id: opts.id ?? '',
    textContent: opts.textContent ?? '',
    classList: {
      contains: (c: string) => classSet.has(c),
    },
    querySelector: (sel: string) => {
      if (opts.hasCxSecretChild && sel.includes('cxsecret')) {
        return {} as Element;
      }
      return null;
    },
    getBoundingClientRect: () => ({ width: 100, height: 24, left: 0, top: 0 }),
  } as unknown as Element;
}

const originalGlobals = {
  chrome: (globalThis as Record<string, unknown>).chrome,
  window: (globalThis as Record<string, unknown>).window,
};

afterEach(() => {
  (globalThis as Record<string, unknown>).chrome = originalGlobals.chrome;
  (globalThis as Record<string, unknown>).window = originalGlobals.window;
});

describe('Adapter routing', () => {
  test('routes Chaoxing and Unipus domains accurately and rejects unknown URLs', () => {
    const cx1 = resolveAdapterForUrl('https://mooc1.chaoxing.com/mycourse/studentstudy');
    expect(cx1?.platform).toBe('chaoxing');

    const cx2 = resolveAdapterForUrl('https://mooc2-ans.chaoxing.com/mooc2-ans/visit/interaction');
    expect(cx2?.platform).toBe('chaoxing');

    const unipus1 = resolveAdapterForUrl('https://uai.unipus.cn/home');
    expect(unipus1?.platform).toBe('unipus');
    unipus1?.dispose?.();

    const unipus2 = resolveAdapterForUrl('https://ucontent.unipus.cn/_pc_default/pc.html');
    expect(unipus2?.platform).toBe('unipus');
    unipus2?.dispose?.();

    const unknown = resolveAdapterForUrl('https://example.com/course');
    expect(unknown).toBeNull();
  });

  test('restricts Chaoxing auto-start to actual study/quiz pages', () => {
    expect(
      isChaoxingStudyUrl('https://mooc1.chaoxing.com/mycourse/studentstudy?chapterId=123'),
    ).toBe(true);
    expect(isChaoxingStudyUrl('https://mooc1.chaoxing.com/work/doHomeWorkNew?workId=1')).toBe(
      true,
    );
    expect(isChaoxingStudyUrl('https://mooc1.chaoxing.com/knowledge/cards?clazzid=1')).toBe(true);
    expect(isChaoxingStudyUrl('https://i.chaoxing.com/base?t=123')).toBe(false);
    expect(
      isChaoxingStudyUrl('https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseId=1'),
    ).toBe(false);
  });

  test('restricts Unipus auto-start to actual ucontent courseware pages', () => {
    expect(
      isUnipusStudyUrl(
        'https://ucontent.unipus.cn/_explorationpc_default/pc.html?cid=123#/course-v2:7508e4cf30020a7+nhce_v4_rw_1+20230116/courseware/abc',
      ),
    ).toBe(true);
    expect(
      isUnipusStudyUrl('https://ucontent.unipus.cn/_pc_default/pc.html#/course-v3:abc/courseware/def'),
    ).toBe(true);
    expect(
      isUnipusStudyUrl('https://sso.unipus.cn/sso/login?service=https%3A%2F%2Fucontent.unipus.cn'),
    ).toBe(false);
    expect(isUnipusStudyUrl('https://ucloud.unipus.cn/portal/sso/login')).toBe(false);
    expect(
      isUnipusStudyUrl('https://uai.unipus.cn/app/cmgt/course-management?tutorialName=test'),
    ).toBe(false);
    expect(
      isUnipusStudyUrl('https://uai.unipus.cn/app/cmgt/resource-detail/?courseResourceId=1'),
    ).toBe(false);
  });

  test('detects Unipus discussion/comment pages accurately for automatic skip', () => {
    expect(isUnipusDiscussionText('全部评论 (0条) 暂无任何评论 我来评论')).toBe(true);
    expect(isUnipusDiscussionText('暂无任何评论')).toBe(true);
    expect(isUnipusDiscussionText('1. Choose the best answer. A. Apple B. Banana')).toBe(false);
  });
});

describe('detectEncryptedFont', () => {
  test('flags .font-cxsecret class and PUA Unicode glyphs', () => {
    expect(
      detectEncryptedFont(makeMockElement({ classes: ['font-cxsecret'], textContent: '正常文本' })),
    ).toBe(true);
    expect(
      detectEncryptedFont(makeMockElement({ hasCxSecretChild: true, textContent: '题目' })),
    ).toBe(true);
    expect(
      detectEncryptedFont(makeMockElement({ textContent: '下面选项正确的是\uE123\uE456' })),
    ).toBe(true);
    expect(
      detectEncryptedFont(makeMockElement({ textContent: '国防的基本职能包括哪些？' })),
    ).toBe(false);
  });
});

describe('queryWithHotPatch', () => {
  test('prioritizes dynamic selector override from chrome.storage.local', async () => {
    const hotEl = makeMockElement({ id: 'new-next-btn', textContent: '下一节' });
    const oldEl = makeMockElement({ id: 'old-next-btn', textContent: '旧按钮' });

    const mockStore: Record<string, unknown> = {
      [STORAGE_KEYS.DYNAMIC_SELECTORS]: {
        'chaoxing.nextButton': {
          key: 'chaoxing.nextButton',
          platform: 'chaoxing',
          selector: '#new-next-btn',
          updatedAt: Date.now(),
          hitCount: 0,
        },
      },
    };

    (globalThis as Record<string, unknown>).chrome = {
      storage: {
        local: {
          get: async (key: string) => ({ [key]: mockStore[key] }),
          set: async (patch: Record<string, unknown>) => {
            Object.assign(mockStore, patch);
          },
        },
      },
    };
    (globalThis as Record<string, unknown>).window = {};

    const mockDoc = {
      documentElement: { clientWidth: 1280 },
      defaultView: {},
      querySelector: (sel: string) => (sel === '#new-next-btn' ? hotEl : null),
      querySelectorAll: (sel: string) => {
        if (sel === 'iframe, frame') return [];
        if (sel === '#prevNextFocusNext') return [oldEl];
        return [];
      },
    } as unknown as Document;

    const hit = await queryWithHotPatch('chaoxing.nextButton', ['#prevNextFocusNext'], {
      rootDoc: mockDoc,
    });
    expect(hit).not.toBeNull();
    expect(hit?.fromHotPatch).toBe(true);
    expect(hit?.element).toBe(hotEl);
  });

  test('falls back cleanly to default selectors when hot-patch selector misses', async () => {
    const fallbackEl = makeMockElement({ id: 'prevNextFocusNext', textContent: '下一节' });

    const mockStore: Record<string, unknown> = {
      [STORAGE_KEYS.DYNAMIC_SELECTORS]: {
        'chaoxing.nextButton': {
          key: 'chaoxing.nextButton',
          platform: 'chaoxing',
          selector: '#missing-selector',
          updatedAt: Date.now(),
          hitCount: 0,
        },
      },
    };

    (globalThis as Record<string, unknown>).chrome = {
      storage: {
        local: {
          get: async (key: string) => ({ [key]: mockStore[key] }),
          set: async (patch: Record<string, unknown>) => {
            Object.assign(mockStore, patch);
          },
        },
      },
    };
    (globalThis as Record<string, unknown>).window = {};

    const mockDoc = {
      documentElement: { clientWidth: 1280 },
      defaultView: {},
      querySelector: () => null,
      querySelectorAll: (sel: string) => {
        if (sel === 'iframe, frame') return [];
        if (sel === '#prevNextFocusNext') return [fallbackEl];
        return [];
      },
    } as unknown as Document;

    const hit = await queryWithHotPatch('chaoxing.nextButton', ['#prevNextFocusNext'], {
      rootDoc: mockDoc,
    });
    expect(hit).not.toBeNull();
    expect(hit?.fromHotPatch).toBe(false);
    expect(hit?.element).toBe(fallbackEl);
  });
});

describe('evaluateChaoxingBadgeElements', () => {
  test('never confuses unfinished .ans-job-icon-clear with completed', () => {
    const docUnfinished = {
      querySelector: (sel: string) =>
        sel.includes('未完成') ? ({} as Element) : null,
    } as unknown as Document;
    expect(evaluateChaoxingBadgeElements([docUnfinished])).toBe('unfinished');

    const docFinishedByLabel = {
      querySelector: (sel: string) =>
        sel.includes('已完成') && !sel.includes('not(') && !sel.includes('未完成')
          ? ({} as Element)
          : null,
    } as unknown as Document;
    expect(evaluateChaoxingBadgeElements([docFinishedByLabel])).toBe('completed');

    const docFinishedContainer = {
      querySelector: (sel: string) =>
        sel.includes('.ans-attach-ct.ans-job-finished') ? ({} as Element) : null,
    } as unknown as Document;
    expect(evaluateChaoxingBadgeElements([docFinishedContainer])).toBe('completed');

    const docNone = { querySelector: () => null } as unknown as Document;
    expect(evaluateChaoxingBadgeElements([docNone])).toBe('unknown');

    const docMixed = {
      querySelector: (sel: string) => {
        if (sel === '.ans-job-icon:not([aria-label*="已完成"])') {
          return { closest: () => null } as unknown as Element;
        }
        if (sel.includes('.ans-attach-ct.ans-job-finished')) {
          return {} as Element;
        }
        return null;
      },
    } as unknown as Document;
    expect(evaluateChaoxingBadgeElements([docMixed])).toBe('unfinished');
  });

  test('evaluateAttachmentElement distinguishes completed vs unfinished attachment containers', () => {
    const finishedContainer = {
      classList: { contains: (c: string) => c === 'ans-job-finished' },
      querySelector: () => null,
    } as unknown as Element;
    expect(evaluateAttachmentElement(finishedContainer)).toBe('completed');

    const iconCompleted = {
      classList: { contains: () => false },
      querySelector: (sel: string) =>
        sel === '.ans-job-icon'
          ? ({ getAttribute: () => '任务点已完成' } as unknown as Element)
          : null,
    } as unknown as Element;
    expect(evaluateAttachmentElement(iconCompleted)).toBe('completed');

    const iconUnfinishedLabel = {
      classList: { contains: () => false },
      querySelector: (sel: string) =>
        sel === '.ans-job-icon'
          ? ({ getAttribute: () => '任务点未完成' } as unknown as Element)
          : null,
    } as unknown as Element;
    expect(evaluateAttachmentElement(iconUnfinishedLabel)).toBe('unfinished');

    const iconBareUnfinished = {
      classList: { contains: () => false },
      querySelector: (sel: string) =>
        sel === '.ans-job-icon' ? ({ getAttribute: () => '' } as unknown as Element) : null,
    } as unknown as Element;
    expect(evaluateAttachmentElement(iconBareUnfinished)).toBe('unfinished');
  });
});

describe('extractChaoxingOptionsFromContainer', () => {
  test('never duplicates options when .answerBg contains nested .answer_p', () => {
    const makeOpt = (letter: string, body: string): Element => {
      const answerP = {
        textContent: body,
        matches: (s: string) => s === '.answer_p',
        querySelector: () => null,
        getAttribute: () => null,
      } as unknown as Element;
      const badge = { textContent: letter } as unknown as Element;
      return {
        textContent: `${letter} ${body}`,
        matches: () => false,
        getAttribute: () => null,
        querySelector: (sel: string) => {
          if (sel.includes('num_option')) return badge;
          if (sel === '.answer_p') return answerP;
          return null;
        },
      } as unknown as Element;
    };

    const answerBgList = [
      makeOpt('A', '團'),
      makeOpt('B', '圍'),
      makeOpt('C', '國'),
      makeOpt('D', '園'),
    ];
    const mockContainer = {
      querySelectorAll: (sel: string) => {
        if (sel === '.stem_answer .answerBg') return answerBgList;
        return [];
      },
    } as unknown as Element;

    const extracted = extractChaoxingOptionsFromContainer(mockContainer);
    expect(extracted).toHaveLength(4);
    expect(extracted.map((o) => `${o.label}:${o.text}`)).toEqual([
      'A:A. 團',
      'B:B. 圍',
      'C:C. 國',
      'D:D. 園',
    ]);
  });
});
