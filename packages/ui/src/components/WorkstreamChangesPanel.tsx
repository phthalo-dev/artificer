import {
  Alert,
  Button,
  HStack,
  Select,
  Stack,
  Table,
  Text,
} from '@var-ui/react';
import { useState } from 'react';
import {
  useRestoreCheckpoint,
  useWorkstreamCheckpoints,
  useWorkstreamDiff,
} from '../api/hooks';
import { formatTime } from '../format';
import { PatchView } from './PatchView';
import { QueryPanel } from './QueryPanel';

/**
 * The workspace diff between two checkpoints (the first and latest by
 * default), plus a restore action per checkpoint. `canRestore` mirrors the
 * runtime's gate, which is what actually refuses a restore during a run.
 */
export function WorkstreamChangesPanel({
  workstreamId,
  canRestore,
}: {
  workstreamId: string;
  canRestore: boolean;
}) {
  const checkpoints = useWorkstreamCheckpoints(workstreamId);
  const [from, setFrom] = useState<number>();
  const [to, setTo] = useState<number>();
  const fromN = from ?? checkpoints.data?.[0]?.n;
  const toN = to ?? checkpoints.data?.at(-1)?.n;
  // A diff between two fixed checkpoints never changes. Resolving the
  // defaults here means a new checkpoint changes the query key instead of the
  // diff being polled.
  const diff = useWorkstreamDiff(
    fromN === undefined ? undefined : workstreamId,
    fromN,
    toN,
  );
  const restore = useRestoreCheckpoint(workstreamId);

  return (
    <QueryPanel noun="checkpoints" query={checkpoints}>
      {(list) => {
        if (list.length === 0) {
          return (
            <Text tone="secondary" size="sm">
              No checkpoints yet. One is captured before and after each agent
              turn.
            </Text>
          );
        }
        const options = list.map((checkpoint) => ({
          value: String(checkpoint.n),
          label: `#${checkpoint.n} ${checkpoint.label}`,
        }));

        return (
          <Stack gap="lg">
            <Stack gap="sm">
              <HStack gap="sm" wrap>
                <Select
                  label="From"
                  options={options}
                  value={String(fromN)}
                  onValueChange={(value) =>
                    setFrom(value ? Number(value) : undefined)
                  }
                />
                <Select
                  label="To"
                  options={options}
                  value={String(toN)}
                  onValueChange={(value) =>
                    setTo(value ? Number(value) : undefined)
                  }
                />
              </HStack>
              <QueryPanel noun="diff" query={diff}>
                {(data) =>
                  data.patch ? (
                    <PatchView patch={data.patch} />
                  ) : (
                    <Text tone="secondary" size="sm">
                      No changes between these checkpoints.
                    </Text>
                  )
                }
              </QueryPanel>
            </Stack>

            <Stack gap="xs">
              <Text tone="secondary" size="sm">
                Restore resets the workspace files only. The agent&apos;s
                conversation is not rolled back.
              </Text>
              {restore.error && (
                <Alert tone="danger" title="Restore failed">
                  {restore.error.message}
                </Alert>
              )}
              <Table striped>
                <Table.Header>
                  <Table.Row>
                    <Table.Column>#</Table.Column>
                    <Table.Column>Checkpoint</Table.Column>
                    <Table.Column>Captured</Table.Column>
                    <Table.Column>Restore</Table.Column>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {[...list].reverse().map((checkpoint) => (
                    <Table.Row key={checkpoint.n}>
                      <Table.Cell>
                        <Text size="sm" weight="semibold">
                          {checkpoint.n}
                        </Text>
                      </Table.Cell>
                      <Table.Cell>
                        <Text size="sm">{checkpoint.label}</Text>
                      </Table.Cell>
                      <Table.Cell>
                        <Text size="sm" tone="secondary">
                          {formatTime(checkpoint.capturedAt)}
                        </Text>
                      </Table.Cell>
                      <Table.Cell>
                        <Button
                          appearance="outline"
                          size="sm"
                          disabled={!canRestore || restore.isPending}
                          loading={
                            restore.isPending &&
                            restore.variables === checkpoint.n
                          }
                          onClick={() => restore.mutate(checkpoint.n)}
                        >
                          Restore
                        </Button>
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
            </Stack>
          </Stack>
        );
      }}
    </QueryPanel>
  );
}
