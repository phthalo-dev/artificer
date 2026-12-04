import { style, t } from '../styles/system';

export const patchBlock = style('patch-block', {
  margin: 0,
  overflowX: 'auto',
  fontSize: t.fontSize.xs.var,
  fontFamily: t.fontFamily.mono.var,
  lineHeight: t.lineHeight.relaxed.var,
});

export const patchLine = style('patch-line', {
  whiteSpace: 'pre-wrap',
  color: t.color.text.primary.var,
});

export const patchAdd = style('patch-add', {
  color: t.color.code.addition.var,
  backgroundColor: t.color.code.additionBackground.var,
});

export const patchDel = style('patch-del', {
  color: t.color.code.deletion.var,
  backgroundColor: t.color.code.deletionBackground.var,
});

export const patchHunk = style('patch-hunk', {
  color: t.color.tone.info.foreground.var,
});

export const patchMeta = style('patch-meta', {
  color: t.color.text.secondary.var,
});
