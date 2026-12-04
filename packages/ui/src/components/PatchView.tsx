import { Card } from '@var-ui/react';
import { cx } from '../styles/system';
import {
  patchAdd,
  patchBlock,
  patchDel,
  patchHunk,
  patchLine,
  patchMeta,
} from './PatchView.styles';

function patchLineClass(line: string): string | undefined {
  if (line.startsWith('+') && !line.startsWith('+++')) return patchAdd;
  if (line.startsWith('-') && !line.startsWith('---')) return patchDel;
  if (line.startsWith('@@')) return patchHunk;
  if (
    line.startsWith('diff ') ||
    line.startsWith('index ') ||
    line.startsWith('+++') ||
    line.startsWith('---')
  )
    return patchMeta;
  return undefined;
}

export function PatchView({ patch }: { patch: string }) {
  const lines = patch.split('\n');
  return (
    <Card>
      <pre className={patchBlock}>
        {lines.map((line, i) => (
          <div key={i} className={cx(patchLine, patchLineClass(line))}>
            {line || ' '}
          </div>
        ))}
      </pre>
    </Card>
  );
}
