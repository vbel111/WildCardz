import { useState } from 'react';
import { Alert, Modal, Pressable, ScrollView, View } from 'react-native';
import { Body, Label, OutlineButton, Panel } from '@/components/ui';
import { useRoom, type RoomReport } from '@/services/online';
import { colors } from '@/theme';

export function reportOnlineContent(report: RoomReport) {
  Alert.alert(report.kind === 'answer' ? 'Report this answer?' : 'Report this player?',
    'Wildcardz support will review your report.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Report',
        onPress: async () => {
          try {
            await useRoom.getState().report(report);
            Alert.alert('Report sent', 'Thanks for letting us know.');
          } catch (error) {
            Alert.alert('Could not send report', error instanceof Error ? error.message : 'Please try again.');
          }
        },
      },
    ]);
}

export function OnlinePlayerMenu({ target, onClose }: { target: string | 'roster' | null; onClose: () => void }) {
  const { players, me, block, remove } = useRoom();
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reportStatus, setReportStatus] = useState('');
  const player = players.find((p) => p.id === (target === 'roster' ? selected : target) && p.id !== me?.id);
  const close = () => {
    setSelected(null);
    setReportStatus('');
    onClose();
  };
  const reportPlayer = async (id: string) => {
    setBusy(true);
    try {
      await useRoom.getState().report({ kind: 'player', target: id });
      setReportStatus('Report sent to Wildcardz support.');
    } catch (error) {
      setReportStatus(error instanceof Error ? error.message : 'Could not send report. Please try again.');
    } finally {
      setBusy(false);
    }
  };
  const moderate = async (action: 'block' | 'remove', id: string) => {
    setBusy(true);
    try {
      await (action === 'block' ? block(id) : remove(id));
      close();
    } catch (error) {
      Alert.alert('Could not update room', error instanceof Error ? error.message : 'Please try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible={target !== null} transparent animationType="fade" onRequestClose={close}>
      <View style={{ flex: 1, justifyContent: 'center', padding: 24, backgroundColor: '#000A' }}>
        <Panel style={{ gap: 12, maxHeight: '80%' }}>
          <Label size={30}>{player ? player.name : 'PLAYERS'}</Label>
          {player ? (
            <>
              <Body size={14}>
                {me?.host ? 'Blocking removes this player from your room.' : 'Blocking leaves this room and keeps you apart in future rooms.'}
              </Body>
              <OutlineButton label="Block player" disabled={busy} onPress={() => void moderate('block', player.id)} />
              {me?.host ? <OutlineButton label="Remove from room" disabled={busy} onPress={() => void moderate('remove', player.id)} /> : null}
              <OutlineButton label="Report player" disabled={busy} onPress={() => void reportPlayer(player.id)} />
              {reportStatus ? <Body size={14} accessibilityLiveRegion="polite">{reportStatus}</Body> : null}
            </>
          ) : (
            <ScrollView keyboardShouldPersistTaps="handled">
              {players.filter((p) => p.id !== me?.id).map((p) => (
                <OutlineButton key={p.id} label={p.name} style={{ marginBottom: 8 }} onPress={() => setSelected(p.id)} />
              ))}
            </ScrollView>
          )}
          <OutlineButton label="Close" onPress={close} />
        </Panel>
      </View>
    </Modal>
  );
}

export function ReportAnswer({ roundKey, text }: { roundKey: string; text: string }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Report answer: ${text}`} hitSlop={4}
      onPress={() => reportOnlineContent({ kind: 'answer', roundKey, text })}
      style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 10 }}>
      <Body size={13} bold color={colors.yellow}>Report</Body>
    </Pressable>
  );
}
