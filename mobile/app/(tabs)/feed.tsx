import React, { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  TouchableOpacity,
  RefreshControl,
  Image,
  Modal,
  TextInput,
  Alert,
  Platform,
  KeyboardAvoidingView,
  Keyboard,
  ScrollView,
} from 'react-native';
import { useKeyboard } from '../../lib/useKeyboard';
import Ionicons from '@expo/vector-icons/Ionicons';
import { supabase, supabaseAdmin } from '../../lib/supabase';
import { useAuthStore } from '../../store/useAuthStore';
import {
  useFeedStore,
  FeedFilterType,
  isChoreItem,
  isComplaintItem,
  isLeaveItem,
  isUnapprovedItem,
  isWeeklyItem,
} from '../../store/useFeedStore';
import { COLORS, FONTS, SPACING, RADIUS } from '../../constants/theme';
import AppIcon from '../../components/AppIcon';
import { notifyChoreApproved } from '../../lib/api';
import {
  parseLogNotes,
  encodeLogNotes,
  verifyTaskLog,
  deleteChoreLog,
  addAnonymousFeedback,
  toggleTaskLogReaction,
  TaskLogMetadata,
  parseWeeklyAnnouncementMetadata,
} from '../../lib/taskWorkflow';
import {
  parseLeaveMetadata,
  approveLeaveRequest,
  deleteLeaveRequest,
} from '../../lib/leaveWorkflow';
import {
  parseComplaintMetadata,
  upvoteComplaint,
  withdrawComplaint,
  ComplaintMetadata,
} from '../../lib/complaintWorkflow';

const REACTION_EMOJIS = ['🙌', '🔥', '👏', '❤️', '⚡'];

const FILTER_TABS: { key: FeedFilterType; label: string; icon: keyof typeof Ionicons.glyphMap }[] = [
  { key: 'chores', label: 'Chores', icon: 'checkbox-outline' },
  { key: 'complaints', label: 'Complaints', icon: 'alert-circle-outline' },
  { key: 'leaves', label: 'Leave', icon: 'airplane-outline' },
  { key: 'unapproved', label: 'Unapproved', icon: 'hourglass-outline' },
];

interface FeedItem {
  id: string;
  user_id: string;
  completed_at: string;
  credits_awarded: number;
  photo_url: string | null;
  notes: string | null;
  profiles: { username: string; avatar_url: string };
  task_templates: { name: string; icon: string; category?: string; base_credits?: number };
}

export default function FeedScreen() {
  const { profile, refreshProfile } = useAuthStore();
  const { keyboardHeight } = useKeyboard();
  const {
    activeFilter,
    setActiveFilter,
    unreadCounts,
    loadSeenState,
    isItemSeen,
    computeUnreadCounts,
    markItemsSeen,
    markAllSeen,
  } = useFeedStore();
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [membersCount, setMembersCount] = useState(1);
  const [refreshing, setRefreshing] = useState(false);

  // Suppress realtime reload during optimistic reaction/feedback updates to prevent flicker
  const suppressRealtimeRef = useRef(false);

  // Anonymous Feedback Modal (for chore logs and leave requests) State
  const [feedbackLogId, setFeedbackLogId] = useState<string | null>(null);
  const [feedbackText, setFeedbackText] = useState('');
  const [submittingFeedback, setSubmittingFeedback] = useState(false);

  useEffect(() => {
    if (profile?.id) {
      loadSeenState(profile.id);
    }
  }, [profile?.id, loadSeenState]);

  const loadFeed = useCallback(async () => {
    if (!profile?.house_id) return;
    try {
      const { data: memberProfiles } = await supabaseAdmin
        .from('profiles')
        .select('id')
        .eq('house_id', profile.house_id);

      const memberIds = memberProfiles?.map((m) => m.id) ?? [];
      setMembersCount(memberIds.length);

      if (memberIds.length === 0) {
        setFeed([]);
        computeUnreadCounts([]);
        return;
      }

      const { data } = await supabaseAdmin
        .from('task_logs')
        .select('*, profiles(username, avatar_url), task_templates(name, icon, category, base_credits)')
        .in('user_id', memberIds)
        .order('completed_at', { ascending: false })
        .limit(50);

      const rawLogs = (data as FeedItem[]) ?? [];
      // Deduplicate: ensure only 1 Sunday Awards Ceremony card per weekKey is shown in the feed
      const seenWeeks = new Set<string>();
      const dedupedLogs = rawLogs.filter((item) => {
        const weeklyMeta = parseWeeklyAnnouncementMetadata(item.notes);
        if (weeklyMeta?.weekKey) {
          if (seenWeeks.has(weeklyMeta.weekKey)) return false;
          seenWeeks.add(weeklyMeta.weekKey);
        }
        return true;
      });

      setFeed(dedupedLogs);
      computeUnreadCounts(dedupedLogs);
    } catch (_) {}
  }, [profile?.house_id, computeUnreadCounts]);

  useEffect(() => {
    loadFeed();
    if (!profile?.house_id) return;

    const channel = supabase
      .channel('feed-channel')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'task_logs' }, () => {
        if (!suppressRealtimeRef.current) { loadFeed(); }
      })
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [profile?.house_id, loadFeed]);

  const onRefresh = async () => {
    setRefreshing(true);
    await loadFeed();
    setRefreshing(false);
  };

  const handleVerify = async (logId: string) => {
    if (!profile?.id) return;

    const targetItem = feed.find((f) => f.id === logId);
    if (targetItem && targetItem.user_id === profile.id) {
      if (Platform.OS === 'web') {
        alert('You cannot approve your own chore. A roommate must approve it.');
      } else {
        Alert.alert('Notice', 'You cannot approve your own chore. A roommate must approve it.');
      }
      return;
    }

    const executeApprove = async () => {
      // Optimistically update feed immediately to approved
      setFeed((prevFeed) =>
        prevFeed.map((log) => {
          if (log.id === logId) {
            const currentMeta = parseLogNotes(log.notes);
            const updatedMeta: TaskLogMetadata = {
              ...currentMeta,
              status: 'completed',
              verifiedBy: profile.id,
              verifiedByName: profile.username,
              verifiedAt: new Date().toISOString(),
            };
            return { ...log, notes: encodeLogNotes(updatedMeta) };
          }
          return log;
        })
      );

      const res = await verifyTaskLog(logId, profile.id, profile.username);
      if (res.success && targetItem?.user_id) {
        notifyChoreApproved({
          logId,
          workerUserId: targetItem.user_id,
          taskName: (targetItem as any).task?.name || targetItem.task_templates?.name || 'chore',
          award: targetItem.task_templates?.base_credits ?? targetItem.credits_awarded ?? 20,
        }).catch((err) => console.warn('[PushNotification] Failed to notify chore creator:', err));
      }
      if (res.success) {
        if (profile?.id) {
          markItemsSeen(profile.id, [logId], feed);
        }
        if (Platform.OS === 'web') {
          alert('Approved! 👍 XP points have been awarded.');
        } else {
          Alert.alert('Approved! 👍', 'You approved this chore. XP points have been awarded.');
        }
        await loadFeed();
        refreshProfile();
      } else {
        if (Platform.OS === 'web') {
          alert(res.error || 'Failed to approve chore.');
        } else {
          Alert.alert('Notice', res.error || 'Failed to approve chore.');
        }
        await loadFeed();
      }
    };

    if (Platform.OS === 'web') {
      const confirmed =
        typeof window !== 'undefined'
          ? window.confirm('Approve this chore and award XP points?')
          : true;
      if (confirmed) {
        await executeApprove();
      }
    } else {
      Alert.alert('Approve Chore', 'Approve this chore and award XP to your roommate?', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Approve', onPress: executeApprove },
      ]);
    }
  };

  const handleDeleteChore = async (logId: string, isPending: boolean) => {
    if (!profile?.id) return;

    const doDelete = async () => {
      // Optimistic delete
      setFeed((prev) => prev.filter((item) => item.id !== logId));
      const res = await deleteChoreLog(logId, profile.id);
      if (res.success) {
        refreshProfile();
      } else {
        const err = res.error || 'Failed to delete chore log';
        if (Platform.OS === 'web') alert(err);
        else Alert.alert('Error', err);
        await loadFeed();
      }
    };

    const confirmMsg = isPending
      ? 'Are you sure you want to delete this chore log?'
      : 'Are you sure you want to delete this approved chore? The awarded XP will be deducted from your profile.';

    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined' && window.confirm(confirmMsg)) {
        await doDelete();
      }
    } else {
      Alert.alert('Delete Chore Log', confirmMsg, [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete', style: 'destructive', onPress: doDelete },
      ]);
    }
  };

  const handleApproveLeave = async (logId: string) => {
    if (!profile?.id || !profile?.house_id) return;

    const doApprove = async () => {
      const res = await approveLeaveRequest({
        logId,
        approverUserId: profile.id,
        approverUsername: profile.username,
        houseId: profile.house_id!,
      });

      if (res.success) {
        if (profile?.id) {
          markItemsSeen(profile.id, [logId], feed);
        }
        if (res.isFullyApproved) {
          const msg = 'Leave approved! All roommates have approved this request and XP points have been awarded.';
          if (Platform.OS === 'web') alert(msg);
          else Alert.alert('Fully Approved! 🎉', msg);
        } else {
          const msg = 'You approved this leave request. Waiting for remaining roommates to approve.';
          if (Platform.OS === 'web') alert(msg);
          else Alert.alert('Approved 👍', msg);
        }
        await loadFeed();
        refreshProfile();
      } else {
        const err = res.error || 'Failed to approve leave request';
        if (Platform.OS === 'web') alert(err);
        else Alert.alert('Notice', err);
        await loadFeed();
      }
    };

    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined' && window.confirm('Approve this leave request for your roommate?')) {
        await doApprove();
      }
    } else {
      Alert.alert('Approve Leave', 'Approve this leave request for your roommate?', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Approve', onPress: doApprove },
      ]);
    }
  };

  const handleDeleteLeave = async (logId: string) => {
    if (!profile?.id) return;

    const doDelete = async () => {
      // Optimistic delete
      setFeed((prev) => prev.filter((item) => item.id !== logId));
      const res = await deleteLeaveRequest(logId, profile.id);
      if (!res.success) {
        const err = res.error || 'Failed to delete leave request';
        if (Platform.OS === 'web') alert(err);
        else Alert.alert('Error', err);
        await loadFeed();
      }
    };

    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined' && window.confirm('Delete this leave request?')) {
        await doDelete();
      }
    } else {
      Alert.alert('Delete Leave Request', 'Are you sure you want to delete your leave request?', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete', style: 'destructive', onPress: doDelete },
      ]);
    }
  };

  const handleUpvoteComplaint = async (logId: string) => {
    if (!profile?.id || !profile?.house_id) return;

    const item = feed.find((f) => f.id === logId);
    const meta = parseComplaintMetadata(item?.notes);
    if (!meta) return;

    if (meta.accusedId === profile.id) {
      const msg = 'You cannot vote on a complaint filed against yourself.';
      if (Platform.OS === 'web') alert(msg);
      else Alert.alert('Notice', msg);
      return;
    }

    if (meta.reporterId === profile.id) {
      const msg = 'You cannot upvote a complaint you filed.';
      if (Platform.OS === 'web') alert(msg);
      else Alert.alert('Notice', msg);
      return;
    }

    if (meta.upvotes.includes(profile.id)) {
      const msg = 'You have already upvoted this complaint.';
      if (Platform.OS === 'web') alert(msg);
      else Alert.alert('Notice', msg);
      return;
    }

    const doUpvote = async () => {
      // Optimistic update
      setFeed((prev) =>
        prev.map((f) => {
          if (f.id === logId) {
            const currentMeta = parseComplaintMetadata(f.notes);
            if (!currentMeta) return f;
            const updatedUpvotes = [...currentMeta.upvotes, profile.id];
            const isUpheld = updatedUpvotes.length >= currentMeta.requiredUpvotes;
            const updatedMeta: ComplaintMetadata = {
              ...currentMeta,
              upvotes: updatedUpvotes,
              status: isUpheld ? 'upheld' : 'pending',
              upheldAt: isUpheld ? new Date().toISOString() : undefined,
            };
            return { ...f, notes: JSON.stringify(updatedMeta) };
          }
          return f;
        })
      );

      const res = await upvoteComplaint({
        logId,
        voterUserId: profile.id,
        voterUsername: profile.username,
        houseId: profile.house_id!,
      });

      if (res.success) {
        if (profile?.id) {
          markItemsSeen(profile.id, [logId], feed);
        }
        if (res.isUpheld) {
          const msg = `Complaint upheld! ${meta.accusedUsername} has received -${meta.streakPenalty || 25} streaks and -${meta.streakPenalty || 25} XP penalty.`;
          if (Platform.OS === 'web') alert(msg);
          else Alert.alert('Complaint Upheld! ⚠️', msg);
        } else {
          const msg = 'You upvoted this complaint. Waiting for remaining roommates.';
          if (Platform.OS === 'web') alert(msg);
          else Alert.alert('Upvoted 👍', msg);
        }
        await loadFeed();
        refreshProfile();
      } else {
        const err = res.error || 'Failed to upvote complaint';
        if (Platform.OS === 'web') alert(err);
        else Alert.alert('Notice', err);
        await loadFeed();
      }
    };

    if (Platform.OS === 'web') {
      const confirmed =
        typeof window !== 'undefined'
          ? window.confirm(
              `Upvote this complaint? If required upvotes are reached, ${meta.accusedUsername} will lose ${meta.streakPenalty || 25} streaks and ${meta.streakPenalty || 25} XP.`
            )
          : true;
      if (confirmed) await doUpvote();
    } else {
      Alert.alert(
        'Upvote Complaint',
        `Upvote this complaint? If corroborated by roommates, ${meta.accusedUsername} will receive -${meta.streakPenalty || 25} streaks and -${meta.streakPenalty || 25} XP penalty.`,
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Upvote 👍', onPress: doUpvote },
        ]
      );
    }
  };

  const handleWithdrawComplaint = async (logId: string) => {
    if (!profile?.id) return;

    const doWithdraw = async () => {
      setFeed((prev) => prev.filter((item) => item.id !== logId));
      const res = await withdrawComplaint(logId, profile.id);
      if (!res.success) {
        const err = res.error || 'Failed to withdraw complaint';
        if (Platform.OS === 'web') alert(err);
        else Alert.alert('Error', err);
        await loadFeed();
      }
    };

    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined' && window.confirm('Withdraw and delete this complaint?')) {
        await doWithdraw();
      }
    } else {
      Alert.alert('Withdraw Complaint', 'Are you sure you want to withdraw this complaint?', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Withdraw', style: 'destructive', onPress: doWithdraw },
      ]);
    }
  };

  const handleSendFeedback = async () => {
    if (!feedbackLogId || !feedbackText.trim()) return;
    const textToSend = feedbackText.trim();
    const logId = feedbackLogId;
    setSubmittingFeedback(true);

    const tempFeedback = {
      id: Math.random().toString(36).slice(2, 9),
      text: textToSend,
      createdAt: new Date().toISOString(),
      isAnonymous: true,
    };

    // Optimistically reflect immediately on the chore card as floating badge
    setFeed((prevFeed) =>
      prevFeed.map((item) => {
        if (item.id === logId) {
          const currentMeta = parseLogNotes(item.notes);
          const updatedMeta: TaskLogMetadata = {
            ...currentMeta,
            feedbacks: [...(currentMeta.feedbacks || []), tempFeedback],
          };
          return { ...item, notes: encodeLogNotes(updatedMeta) };
        }
        return item;
      })
    );

    setFeedbackText('');
    setFeedbackLogId(null);

    // Suppress realtime reload during feedback write to avoid overwriting optimistic state
    suppressRealtimeRef.current = true;
    if (profile?.id) {
      markItemsSeen(profile.id, [logId], feed);
    }
    const res = await addAnonymousFeedback(logId, textToSend);
    suppressRealtimeRef.current = false;
    setSubmittingFeedback(false);

    if (!res.success) {
      if (Platform.OS === 'web') {
        alert(res.error || 'Failed to submit feedback.');
      } else {
        Alert.alert('Error', res.error || 'Failed to submit feedback.');
      }
      await loadFeed();
    }
  };

  const handleEmojiReaction = async (logId: string, emoji: string) => {
    if (!profile?.id) return;

    // Optimistic toggle
    setFeed((prevFeed) =>
      prevFeed.map((item) => {
        if (item.id === logId) {
          const currentMeta = parseLogNotes(item.notes);
          const currentReactions = { ...(currentMeta.reactions || {}) };
          const userList = currentReactions[emoji] || [];

          if (userList.includes(profile.id)) {
            currentReactions[emoji] = userList.filter((uid) => uid !== profile.id);
          } else {
            currentReactions[emoji] = [...userList, profile.id];
          }

          const updatedMeta: TaskLogMetadata = {
            ...currentMeta,
            reactions: currentReactions,
          };
          return { ...item, notes: encodeLogNotes(updatedMeta) };
        }
        return item;
      })
    );

    // Correct arg order: (logId, userId, emoji) — suppress realtime reload on success to avoid flicker
    suppressRealtimeRef.current = true;
    if (profile?.id) {
      markItemsSeen(profile.id, [logId], feed);
    }
    const res = await toggleTaskLogReaction(logId, profile.id, emoji);
    suppressRealtimeRef.current = false;
    if (!res.success) {
      await loadFeed();
    }
  };

  const timeAgo = (dateStr: string) => {
    const diff = Date.now() - new Date(dateStr).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    return `${Math.floor(hrs / 24)}d ago`;
  };

  const handleSelectFilter = (filterKey: FeedFilterType) => {
    setActiveFilter(filterKey);
    if (profile?.id) {
      const itemsToMark = feed.filter((item) => {
        if (filterKey === 'chores') return isChoreItem(item.notes);
        if (filterKey === 'complaints') return isComplaintItem(item.notes);
        if (filterKey === 'leaves') return isLeaveItem(item.notes);
        if (filterKey === 'unapproved') return isUnapprovedItem(item.notes);
        return false;
      });
      if (itemsToMark.length > 0) {
        markItemsSeen(profile.id, itemsToMark.map((i) => i.id), feed);
      }
    }
  };

  const handleMarkAllAsRead = async () => {
    if (!profile?.id) return;
    await markAllSeen(profile.id, feed);
  };

  const filteredFeed = useMemo(() => {
    switch (activeFilter) {
      case 'complaints':
        return feed.filter((item) => isComplaintItem(item.notes));
      case 'leaves':
        return feed.filter((item) => isLeaveItem(item.notes));
      case 'unapproved':
        return feed.filter((item) => isUnapprovedItem(item.notes));
      case 'chores':
      default:
        return feed.filter((item) => isChoreItem(item.notes) || isWeeklyItem(item.notes));
    }
  }, [feed, activeFilter]);

  const emptyInfo = useMemo(() => {
    switch (activeFilter) {
      case 'complaints':
        return {
          title: 'No complaints reported',
          sub: 'All is peaceful! No anonymous complaints reported in the house.',
          icon: 'shield-checkmark-outline' as const,
        };
      case 'leaves':
        return {
          title: 'No leave requests',
          sub: 'No one has applied for leave. Everyone is home!',
          icon: 'airplane-outline' as const,
        };
      case 'unapproved':
        return {
          title: 'All caught up! 🎉',
          sub: 'No chores, complaints, or leave requests waiting for approval.',
          icon: 'checkmark-circle-outline' as const,
        };
      case 'chores':
      default:
        return {
          title: 'No chores found',
          sub: 'Roommates haven\'t logged any chores yet.',
          icon: 'checkbox-outline' as const,
        };
    }
  }, [activeFilter]);

  // Jumble tabs with unseen feed to the front
  const sortedFilterTabs = useMemo(() => {
    return [...FILTER_TABS].sort((a, b) => {
      const countA = unreadCounts[a.key] || 0;
      const countB = unreadCounts[b.key] || 0;

      const hasUnseenA = countA > 0;
      const hasUnseenB = countB > 0;

      // Tabs with unseen feed jumble to the front
      if (hasUnseenA && !hasUnseenB) return -1;
      if (!hasUnseenA && hasUnseenB) return 1;

      // When both have unseen feed: higher count first
      if (hasUnseenA && hasUnseenB) {
        if (countB !== countA) return countB - countA;
      }

      // Default layout order
      const defaultOrder: Record<FeedFilterType, number> = {
        chores: 0,
        complaints: 1,
        leaves: 2,
        unapproved: 3,
        all: 4,
      };
      return defaultOrder[a.key] - defaultOrder[b.key];
    });
  }, [unreadCounts]);

  return (
    <View style={styles.container}>
      {/* Top Bar Header with Title & Mark All Seen */}
      <View style={styles.titleRow}>
        <View style={styles.titleLeft}>
          <Ionicons name="newspaper-outline" size={24} color={COLORS.text} />
          <Text style={styles.title}>Activity Feed</Text>
        </View>
        {unreadCounts.all > 0 && (
          <TouchableOpacity
            style={styles.markAllSeenBtn}
            onPress={handleMarkAllAsRead}
            activeOpacity={0.7}
          >
            <Ionicons name="checkmark-done" size={14} color={COLORS.primary} />
            <Text style={styles.markAllSeenText}>Mark all seen</Text>
          </TouchableOpacity>
        )}
      </View>

      {/* Rectangular Top Bar Filter Tabs (compact & fitted for mobile layout) */}
      <View style={styles.filterBarWrapper}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.filterScrollContent}
        >
          {sortedFilterTabs.map((tab) => {
            const isActive = activeFilter === tab.key;
            const count = unreadCounts[tab.key] || 0;

            return (
              <TouchableOpacity
                key={tab.key}
                style={[styles.filterTab, isActive && styles.filterTabActive]}
                onPress={() => handleSelectFilter(tab.key)}
                activeOpacity={0.75}
              >
                <Ionicons
                  name={tab.icon}
                  size={11}
                  color={isActive ? '#FFFFFF' : '#64748B'}
                />
                <Text
                  style={[styles.filterTabText, isActive && styles.filterTabTextActive]}
                  numberOfLines={1}
                >
                  {tab.label}
                </Text>
                {count > 0 && (
                  <View style={[styles.tabCountBadge, isActive && styles.tabCountBadgeActive]}>
                    <Text style={[styles.tabCountBadgeText, isActive && styles.tabCountBadgeTextActive]}>
                      {count > 99 ? '99+' : count}
                    </Text>
                  </View>
                )}
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      </View>

      <FlatList
        data={filteredFeed}
        keyExtractor={(item) => item.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={COLORS.primary} />}
        contentContainerStyle={{ paddingBottom: 40 }}
        ListEmptyComponent={
          <View style={styles.emptyCard}>
            <View style={styles.emptyIconCircle}>
              <Ionicons name={emptyInfo.icon} size={32} color={COLORS.textLight} />
            </View>
            <Text style={styles.emptyTitle}>{emptyInfo.title}</Text>
            <Text style={styles.emptySub}>{emptyInfo.sub}</Text>
          </View>
        }
        renderItem={({ item }) => {
          const isSeen = isItemSeen(item.id, item.completed_at);

          // Check if item is an Anonymous Complaint
          const complaintMeta = parseComplaintMetadata(item.notes);

          if (complaintMeta) {
            const isAccused = complaintMeta.accusedId === profile?.id;
            const isReporter = complaintMeta.reporterId === profile?.id;
            const isUpheld = complaintMeta.status === 'upheld';
            const upvoteCount = complaintMeta.upvotes.length;
            const requiredUpvotes = complaintMeta.requiredUpvotes || 1;
            const hasUpvoted = profile?.id ? complaintMeta.upvotes.includes(profile.id) : false;
            const progressPct = Math.min(100, Math.round((upvoteCount / requiredUpvotes) * 100));

            return (
              <View
                style={[styles.complaintCard, isUpheld && styles.complaintCardUpheld]}
                onTouchEnd={() => {
                  if (profile?.id && !isSeen) markItemsSeen(profile.id, [item.id], feed);
                }}
              >
                {/* 1. Header Row */}
                <View style={styles.complaintHeader}>
                  <View style={styles.complaintAvatarCircle}>
                    <Text style={styles.complaintAvatarText}>🤫</Text>
                  </View>
                  <View style={styles.complaintHeaderInfo}>
                    <View style={styles.complaintHeaderTitleRow}>
                      <Text style={styles.complaintUsername}>Anonymous Report</Text>
                    </View>
                    <Text style={styles.complaintTimeAndCat}>
                      {complaintMeta.category} • {timeAgo(item.completed_at)}
                    </Text>
                  </View>

                  {!isSeen && (
                    <View style={styles.unseenBadge}>
                      <View style={styles.unseenDot} />
                      <Text style={styles.unseenBadgeText}>NEW</Text>
                    </View>
                  )}

                  {/* Penalty Badge */}
                  <View style={[styles.complaintPenaltyBadge, isUpheld && styles.complaintPenaltyBadgeUpheld]}>
                    <Ionicons name="flame" size={11} color={isUpheld ? '#DC2626' : '#E11D48'} />
                    <Text style={[styles.complaintPenaltyText, isUpheld && { color: '#DC2626' }]}>
                      {isUpheld ? `-${complaintMeta.streakPenalty || 25} Streaks & XP` : `-${complaintMeta.streakPenalty || 25} Streaks & XP Risk`}
                    </Text>
                  </View>
                </View>

                {/* 2. Accused Roommate Banner */}
                <View style={styles.complaintAccusedBanner}>
                  <View style={styles.complaintAccusedLeft}>
                    <Ionicons name="shield-outline" size={13} color="#E11D48" />
                    <Text style={styles.complaintAccusedLabel}>Reported against</Text>
                  </View>
                  <View style={styles.complaintAccusedPill}>
                    <Text style={styles.complaintAccusedAvatar}>{complaintMeta.accusedAvatar || '🧑'}</Text>
                    <Text style={styles.complaintAccusedName}>{complaintMeta.accusedUsername}</Text>
                    {isAccused && <Text style={styles.complaintAccusedYou}> (You)</Text>}
                  </View>
                </View>

                {/* 3. Complaint Message */}
                <View style={styles.complaintContentBox}>
                  <Text style={styles.complaintTitle}>"{complaintMeta.title}"</Text>
                  {complaintMeta.details ? (
                    <Text style={styles.complaintDetails}>{complaintMeta.details}</Text>
                  ) : null}
                </View>

                {/* 4. Voting Progress or Upheld Status */}
                {isUpheld ? (
                  <View style={styles.complaintUpheldBanner}>
                    <Ionicons name="checkmark-circle" size={14} color="#DC2626" />
                    <Text style={styles.complaintUpheldBannerText}>
                      Upheld by roommates. -{complaintMeta.streakPenalty || 25} streaks & -{complaintMeta.streakPenalty || 25} XP penalty applied to @{complaintMeta.accusedUsername}.
                    </Text>
                  </View>
                ) : (
                  <View style={styles.complaintProgressSection}>
                    <View style={styles.complaintProgressHeader}>
                      <Text style={styles.complaintProgressLabel}>
                        <Ionicons name="thumbs-up-outline" size={11} color="#64748B" /> {upvoteCount} of {requiredUpvotes} votes to uphold
                      </Text>
                      <Text style={styles.complaintProgressPct}>{progressPct}%</Text>
                    </View>
                    <View style={styles.complaintProgressBarTrack}>
                      <View style={[styles.complaintProgressBarFill, { width: `${progressPct}%` }]} />
                    </View>
                  </View>
                )}

                {/* 5. Feedback badges (if any) */}
                {(() => {
                  const compFeedbacks = (() => {
                    try {
                      const p = JSON.parse(item.notes || '');
                      return Array.isArray(p.feedbacks) ? p.feedbacks : [];
                    } catch {
                      return [];
                    }
                  })();
                  return compFeedbacks.length > 0 ? (
                    <View style={styles.floatingFeedbackWrapper}>
                      {compFeedbacks.map((fb: any) => (
                        <View key={fb.id} style={styles.floatingFeedbackBadge}>
                          <View style={styles.floatingTag}>
                            <Ionicons name="eye-off" size={11} color="#FFF" />
                          </View>
                          <Text style={styles.floatingFeedbackQuote} numberOfLines={2}>
                            "{fb.text}"
                          </Text>
                          <Text style={styles.floatingFeedbackTime}>{timeAgo(fb.createdAt)}</Text>
                        </View>
                      ))}
                    </View>
                  ) : null;
                })()}

                {/* 6. Unified Clean Footer Action Row */}
                <View style={styles.complaintFooterRow}>
                  {/* Left: Role / Vote State */}
                  <View style={styles.complaintFooterLeft}>
                    {isUpheld ? (
                      <View style={styles.complaintPillClosed}>
                        <Ionicons name="lock-closed" size={10} color="#64748B" />
                        <Text style={styles.complaintPillClosedText}>Resolved</Text>
                      </View>
                    ) : isAccused ? (
                      <View style={styles.complaintPillAccused}>
                        <Ionicons name="alert-circle-outline" size={11} color="#B45309" />
                        <Text style={styles.complaintPillAccusedText}>You are accused</Text>
                      </View>
                    ) : isReporter ? (
                      <View style={styles.complaintPillReporter}>
                        <Ionicons name="eye-off-outline" size={11} color="#7E22CE" />
                        <Text style={styles.complaintPillReporterText}>You filed this</Text>
                      </View>
                    ) : hasUpvoted ? (
                      <View style={styles.complaintPillVoted}>
                        <Ionicons name="checkmark" size={11} color="#059669" />
                        <Text style={styles.complaintPillVotedText}>You Upvoted</Text>
                      </View>
                    ) : (
                      <TouchableOpacity
                        style={styles.complaintUpvoteBtn}
                        onPress={() => handleUpvoteComplaint(item.id)}
                        activeOpacity={0.8}
                      >
                        <Ionicons name="thumbs-up" size={12} color="#FFF" />
                        <Text style={styles.complaintUpvoteBtnText}>Upvote Complaint</Text>
                      </TouchableOpacity>
                    )}
                  </View>

                  {/* Right: Secondary Actions */}
                  <View style={styles.complaintFooterRight}>
                    {isReporter && !isUpheld && (
                      <TouchableOpacity
                        style={styles.complaintWithdrawBtn}
                        onPress={() => handleWithdrawComplaint(item.id)}
                        activeOpacity={0.7}
                      >
                        <Ionicons name="trash-outline" size={11} color="#E11D48" />
                        <Text style={styles.complaintWithdrawBtnText}>Withdraw</Text>
                      </TouchableOpacity>
                    )}

                    <TouchableOpacity
                      style={styles.complaintFeedbackBtn}
                      onPress={() => setFeedbackLogId(item.id)}
                      activeOpacity={0.7}
                    >
                      <Ionicons name="chatbubble-ellipses-outline" size={11} color="#64748B" />
                      <Text style={styles.complaintFeedbackBtnText}>Feedback</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              </View>
            );
          }



                    // Check if item is a Leave Request
          const leaveMeta = parseLeaveMetadata(item.notes);

          if (leaveMeta) {
            const isMine = item.user_id === profile?.id;
            const isApproved = leaveMeta.status === 'approved';
            const totalNeeded = Math.max(1, membersCount - 1);
            const approvedCount = leaveMeta.approvals.length;
            const hasApproved = profile?.id ? leaveMeta.approvals.includes(profile.id) : false;

            return (
              <View
                style={[styles.card, styles.leaveCard, isApproved && styles.leaveCardApproved]}
                onTouchEnd={() => {
                  if (profile?.id && !isSeen) markItemsSeen(profile.id, [item.id], feed);
                }}
              >
                {/* Leave Card Header */}
                <View style={styles.cardHeader}>
                  <Text style={styles.avatar}>{item.profiles?.avatar_url || '🧑'}</Text>
                  <View style={styles.headerInfo}>
                    <View style={styles.usernameRow}>
                      <Text style={styles.username}>{item.profiles?.username || 'Roommate'}</Text>
                      <View style={styles.leavePillTag}>
                        <Ionicons name="airplane" size={10} color="#0284C7" />
                        <Text style={styles.leavePillText}>LEAVE REQUEST</Text>
                      </View>
                    </View>
                    <Text style={styles.time}>{timeAgo(item.completed_at)}</Text>
                  </View>
                  {!isSeen && (
                    <View style={styles.unseenBadge}>
                      <View style={styles.unseenDot} />
                      <Text style={styles.unseenBadgeText}>NEW</Text>
                    </View>
                  )}
                  <View style={[styles.creditsPill, styles.leaveCreditsPill]}>
                    <Ionicons name="flash" size={12} color="#0284C7" />
                    <Text style={[styles.creditsText, { color: '#0284C7' }]}>
                      {isApproved ? `+${leaveMeta.requestedXp} XP awarded` : `+${leaveMeta.requestedXp} XP requested`}
                    </Text>
                  </View>
                </View>

                {/* Leave Details Box */}
                <View style={styles.leaveDetailsBox}>
                  <View style={styles.leaveDetailRow}>
                    <Ionicons name="calendar-outline" size={13} color="#0284C7" />
                    <Text style={styles.leaveDetailLabel}>Duration:</Text>
                    <Text style={styles.leaveDetailValue}>{leaveMeta.duration}</Text>
                  </View>
                  <View style={styles.leaveDetailRow}>
                    <Ionicons name="document-text-outline" size={13} color="#64748B" />
                    <Text style={styles.leaveDetailLabel}>Reason:</Text>
                    <Text style={styles.leaveDetailValue}>{leaveMeta.reason}</Text>
                  </View>
                  {leaveMeta.comments ? (
                    <View style={styles.leaveDetailRow}>
                      <Ionicons name="chatbubble-ellipses-outline" size={13} color="#64748B" />
                      <Text style={styles.leaveDetailLabel}>Comments:</Text>
                      <Text style={styles.leaveDetailValue} numberOfLines={2}>
                        "{leaveMeta.comments}"
                      </Text>
                    </View>
                  ) : null}
                </View>

                {/* Status & Approvals Section */}
                <View style={styles.leaveStatusSection}>
                  {isApproved ? (
                    <View style={styles.leaveApprovedRow}>
                      <Ionicons name="checkmark-circle" size={15} color={COLORS.success} />
                      <Text style={styles.leaveApprovedText}>
                        Approved by all roommates (+{leaveMeta.requestedXp} XP awarded)
                      </Text>
                    </View>
                  ) : (
                    <View style={styles.leavePendingRow}>
                      <View style={styles.pendingBadge}>
                        <Ionicons name="time" size={12} color="#D97706" />
                        <Text style={styles.pendingText}>
                          Approved by {approvedCount} of {totalNeeded} roommates
                        </Text>
                      </View>
                      {!isMine && (
                        hasApproved ? (
                          <View style={styles.alreadyApprovedBadge}>
                            <Ionicons name="checkmark" size={12} color={COLORS.success} />
                            <Text style={styles.alreadyApprovedText}>You approved</Text>
                          </View>
                        ) : (
                          <TouchableOpacity
                            style={styles.approveLeaveBtn}
                            onPress={() => handleApproveLeave(item.id)}
                          >
                            <Ionicons name="checkmark-circle" size={14} color="#FFF" />
                            <Text style={styles.verifyBtnText}>Approve Leave</Text>
                          </TouchableOpacity>
                        )
                      )}
                    </View>
                  )}

                  {/* Delete option for the requester */}
                  {isMine && (
                    <TouchableOpacity
                      style={styles.deleteLeaveBtn}
                      onPress={() => handleDeleteLeave(item.id)}
                    >
                      <Ionicons name="trash-outline" size={12} color={COLORS.error} />
                      <Text style={styles.deleteLeaveBtnText}>Delete Request</Text>
                    </TouchableOpacity>
                  )}
                </View>

              {/* Leave Feedback Badges */}
              {(() => {
                const leaveFeedbacks = (() => {
                  try {
                    const p = JSON.parse(item.notes || '');
                    return Array.isArray(p.feedbacks) ? p.feedbacks : [];
                  } catch { return []; }
                })();
                return leaveFeedbacks.length > 0 ? (
                  <View style={styles.floatingFeedbackWrapper}>
                    {leaveFeedbacks.map((fb: any) => (
                      <View key={fb.id} style={styles.floatingFeedbackBadge}>
                        <View style={styles.floatingTag}>
                          <Ionicons name="eye-off" size={11} color="#FFF" />
                        </View>
                        <Text style={styles.floatingFeedbackQuote} numberOfLines={2}>
                          "{fb.text}"
                        </Text>
                        <Text style={styles.floatingFeedbackTime}>{timeAgo(fb.createdAt)}</Text>
                      </View>
                    ))}
                  </View>
                ) : null;
              })()}

              {/* Leave card footer: Feedback button */}
              <View style={styles.cardBottomRow}>
                <View style={{ flex: 1 }} />
                <TouchableOpacity
                  style={styles.anonActionBtn}
                  onPress={() => setFeedbackLogId(item.id)}
                >
                  <Ionicons name="chatbubble-ellipses-outline" size={12} color={COLORS.primary} />
                  <Text style={styles.anonActionText}>Feedback</Text>
                </TouchableOpacity>
              </View>
              </View>
            );
          }



          // Check if item is a Sunday Weekly Announcement
          const weeklyMeta = parseWeeklyAnnouncementMetadata(item.notes);

          if (weeklyMeta) {
            const isWinner = weeklyMeta.winner?.id === profile?.id;
            const isLoser = weeklyMeta.loser?.id === profile?.id;

            return (
              <View
                style={[styles.card, styles.sundayCard]}
                onTouchEnd={() => {
                  if (profile?.id && !isSeen) markItemsSeen(profile.id, [item.id], feed);
                }}
              >
                {/* Header */}
                <View style={styles.sundayHeader}>
                  <View style={styles.sundayTrophyCircle}>
                    <Text style={{ fontSize: 22 }}>🏆</Text>
                  </View>
                  <View style={styles.sundayHeaderInfo}>
                    <View style={styles.sundayTagRow}>
                      <Text style={styles.sundayTitle}>Sunday Awards Ceremony</Text>
                      <View style={styles.sundayTag}>
                        <Text style={styles.sundayTagText}>WEEKLY RESET</Text>
                      </View>
                    </View>
                    <Text style={styles.sundayTime}>{timeAgo(item.completed_at)}</Text>
                  </View>
                  {!isSeen && (
                    <View style={styles.unseenBadge}>
                      <View style={styles.unseenDot} />
                      <Text style={styles.unseenBadgeText}>NEW</Text>
                    </View>
                  )}
                </View>

                {/* Banner */}
                <View style={styles.sundayBanner}>
                  <Text style={styles.sundayBannerText}>
                    Week {weeklyMeta.weekKey} has wrapped up! Here are your house results:
                  </Text>
                </View>

                {/* 1. Champion / Winner Box */}
                <View style={[styles.ceremonyBox, styles.winnerBox]}>
                  <View style={styles.ceremonyRoleRow}>
                    <View style={styles.ceremonyBadgeWinner}>
                      <Text style={styles.ceremonyBadgeText}>👑 HOUSE CHAMPION</Text>
                    </View>
                  </View>

                  <View style={styles.ceremonyUserRow}>
                    <Text style={styles.ceremonyAvatar}>{weeklyMeta.winner?.avatarUrl || '👑'}</Text>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.ceremonyUsername}>
                        @{weeklyMeta.winner?.username} {isWinner && <Text style={{ color: '#D97706' }}>(You! 🎉)</Text>}
                      </Text>
                      <Text style={styles.ceremonyStats}>
                        Earned {weeklyMeta.winner?.credits} XP • {weeklyMeta.winner?.choresCount} chores completed
                      </Text>
                    </View>
                  </View>

                  {/* Winner Prize Banner from Homescreen Stakes */}
                  <View style={styles.prizeRow}>
                    <Ionicons name="gift" size={13} color="#D97706" />
                    <Text style={styles.prizeText}>Prize: {weeklyMeta.winner?.prize || 'Weekend takeout dinner 🍕'}</Text>
                  </View>
                </View>

                {/* 2. Slacker / Loser Box */}
                <View style={[styles.ceremonyBox, styles.loserBox]}>
                  <View style={styles.ceremonyRoleRow}>
                    <View style={styles.ceremonyBadgeLoser}>
                      <Text style={styles.ceremonyBadgeTextLoser}>🧽 CHORE SLACKER</Text>
                    </View>
                  </View>

                  <View style={styles.ceremonyUserRow}>
                    <Text style={styles.ceremonyAvatar}>{weeklyMeta.loser?.avatarUrl || '🧑'}</Text>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.ceremonyUsername}>
                        @{weeklyMeta.loser?.username} {isLoser && <Text style={{ color: '#E11D48' }}>(You! 😅)</Text>}
                      </Text>
                      <Text style={styles.ceremonyStats}>
                        Earned {weeklyMeta.loser?.credits} XP • {weeklyMeta.loser?.choresCount} chores completed
                      </Text>
                    </View>
                  </View>

                  {/* Fun Penalty Banner */}
                  <View style={styles.penaltyRow}>
                    <Ionicons name="alert-circle" size={13} color="#E11D48" />
                    <Text style={styles.penaltyText}>Penalty: {weeklyMeta.loser?.penalty}</Text>
                  </View>
                </View>

                {/* 3. House Stats Footer */}
                <View style={styles.sundayFooter}>
                  <Text style={styles.sundayFooterText}>
                    🏡 House Total: {weeklyMeta.houseStats?.totalChores || 0} chores finished ({weeklyMeta.houseStats?.totalCredits || 0} total XP)
                  </Text>
                </View>
              </View>
            );
          }

          // Regular Chore Log Card
          const meta: TaskLogMetadata = parseLogNotes(item.notes);
          const isPending = meta.status === 'pending_verification';
          const isMine = item.user_id === profile?.id;

          return (
            <View
              style={styles.card}
              onTouchEnd={() => {
                if (profile?.id && !isSeen) markItemsSeen(profile.id, [item.id], feed);
              }}
            >
              {/* Card Header */}
              <View style={styles.cardHeader}>
                <Text style={styles.avatar}>{item.profiles?.avatar_url || '🧑'}</Text>
                <View style={styles.headerInfo}>
                  <Text style={styles.username}>{item.profiles?.username || 'Roommate'}</Text>
                  <Text style={styles.time}>{timeAgo(item.completed_at)}</Text>
                </View>
                {!isSeen && (
                  <View style={styles.unseenBadge}>
                    <View style={styles.unseenDot} />
                    <Text style={styles.unseenBadgeText}>NEW</Text>
                  </View>
                )}
                {(() => {
                  const choreXp = item.task_templates?.base_credits ?? item.credits_awarded;
                  return (
                    <View style={[styles.creditsPill, isPending && styles.creditsPillPending]}>
                      <Ionicons name="flash" size={12} color={isPending ? COLORS.accent : COLORS.primary} />
                      <Text style={[styles.creditsText, isPending && { color: COLORS.accent }]}>
                        {isPending ? `+${choreXp} XP pending` : `+${choreXp} XP`}
                      </Text>
                    </View>
                  );
                })()}
              </View>

              {/* Task Row */}
              <View style={styles.taskRow}>
                <View style={styles.iconBox}>
                  <AppIcon
                    name={item.task_templates?.icon}
                    category={item.task_templates?.category}
                    size={20}
                    color={COLORS.primary}
                  />
                </View>
                <Text style={styles.taskName}>{item.task_templates?.name || 'Completed Chore'}</Text>
              </View>

              {/* Note */}
              {meta.note ? (
                <View style={styles.noteBox}>
                  <Ionicons name="chatbubble-outline" size={14} color={COLORS.textSecondary} />
                  <Text style={styles.noteText}>{meta.note}</Text>
                </View>
              ) : null}

              {/* Photo Proof Preview */}
              {item.photo_url ? (
                <View style={styles.photoContainer}>
                  <Image source={{ uri: item.photo_url }} style={styles.photoProof} resizeMode="cover" />
                  <View style={styles.photoBadge}>
                    <Ionicons name="camera" size={12} color="#FFF" />
                    <Text style={styles.photoBadgeText}>Photo Proof</Text>
                  </View>
                </View>
              ) : null}

              {/* Verification Section */}
              <View style={styles.verificationSection}>
                {isPending ? (
                  <View style={styles.pendingVerifyRow}>
                    <View style={styles.pendingBadge}>
                      <Ionicons name="time" size={12} color={COLORS.accent} />
                      <Text style={styles.pendingText}>
                        {isMine ? 'Pending roommate approval' : 'Needs approval'}
                      </Text>
                    </View>
                    {!isMine && (
                      <TouchableOpacity style={styles.verifyBtn} onPress={() => handleVerify(item.id)}>
                        <Ionicons name="checkmark-circle" size={14} color="#FFF" />
                        <Text style={styles.verifyBtnText}>Approve</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                ) : (
                  <View style={styles.verifiedRow}>
                    <Ionicons name="checkmark-circle" size={14} color={COLORS.success} />
                    <Text style={styles.verifiedText}>
                      Approved {meta.verifiedByName ? `by ${meta.verifiedByName}` : ''}
                    </Text>
                  </View>
                )}
              </View>

              {/* Floating Anonymous Feedback Badges */}
              {meta.feedbacks && meta.feedbacks.length > 0 && (
                <View style={styles.floatingFeedbackWrapper}>
                  {meta.feedbacks.map((fb) => (
                    <View key={fb.id} style={styles.floatingFeedbackBadge}>
                      <View style={styles.floatingTag}>
                        <Ionicons name="eye-off" size={11} color="#FFF" />
                      </View>
                      <Text style={styles.floatingFeedbackQuote} numberOfLines={2}>
                        "{fb.text}"
                      </Text>
                      <Text style={styles.floatingFeedbackTime}>{timeAgo(fb.createdAt)}</Text>
                    </View>
                  ))}
                </View>
              )}

              {/* Card Footer: 5 Reaction Emojis & Anonymous Feedback Button */}
              <View style={styles.cardBottomRow}>
                {/* 5 Emojis with Live Counts & Member Highlights */}
                <View style={styles.reactionsBar}>
                  {REACTION_EMOJIS.map((emoji) => {
                    const userIds = meta.reactions?.[emoji] || [];
                    const count = userIds.length;
                    const hasReacted = profile?.id ? userIds.includes(profile.id) : false;

                    return (
                      <TouchableOpacity
                        key={emoji}
                        style={[
                          styles.reactionBtn,
                          hasReacted && styles.reactionBtnActive,
                        ]}
                        onPress={() => handleEmojiReaction(item.id, emoji)}
                      >
                        <Text style={styles.reactionEmoji}>{emoji}</Text>
                        {count > 0 && (
                          <Text
                            style={[
                              styles.reactionCount,
                              hasReacted && styles.reactionCountActive,
                            ]}
                          >
                            {count}
                          </Text>
                        )}
                      </TouchableOpacity>
                    );
                  })}
                </View>

                {/* Right Actions: Bin Icon Button (isMine) + Anonymous Feedback Button */}
                <View style={styles.footerRightActions}>
                  {isMine && (
                    <TouchableOpacity
                      style={styles.choreDeleteIconBtn}
                      onPress={() => handleDeleteChore(item.id, isPending)}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                      activeOpacity={0.7}
                    >
                      <Ionicons name="trash-outline" size={13} color={COLORS.error} />
                    </TouchableOpacity>
                  )}

                  {/* Anonymous Feedback Button */}
                  <TouchableOpacity
                    style={styles.anonActionBtn}
                    onPress={() => setFeedbackLogId(item.id)}
                  >
                    <Ionicons name="chatbubble-ellipses-outline" size={12} color={COLORS.primary} />
                    <Text style={styles.anonActionText}>Feedback</Text>
                  </TouchableOpacity>
                </View>
              </View>
            </View>
          );
        }}
      />

      {/* Modal: Add Anonymous Feedback */}
      <Modal
        visible={!!feedbackLogId}
        transparent
        animationType="fade"
        onRequestClose={() => setFeedbackLogId(null)}
        statusBarTranslucent
      >
        <KeyboardAvoidingView
          style={styles.modalOverlay}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        >
          <TouchableOpacity
            style={StyleSheet.absoluteFill}
            activeOpacity={1}
            onPress={() => { Keyboard.dismiss(); setFeedbackLogId(null); }}
          />
          <View style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <View style={styles.modalTitleRow}>
                <Ionicons name="eye-off" size={16} color={COLORS.primary} />
                <Text style={styles.modalTitle}>Leave Anonymous Feedback</Text>
              </View>
              <TouchableOpacity
                onPress={() => setFeedbackLogId(null)}
                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              >
                <Ionicons name="close" size={20} color={COLORS.textSecondary} />
              </TouchableOpacity>
            </View>

            <Text style={styles.anonNotice}>
              Your name and identity will NOT be attached. Roommates will only see "Anonymous Roommate".
            </Text>

            <TextInput
              style={styles.feedbackInput}
              placeholder="e.g. Thanks! Next time remember to empty the lint filter."
              placeholderTextColor={COLORS.textLight}
              value={feedbackText}
              onChangeText={setFeedbackText}
              multiline
              maxLength={200}
            />

            <TouchableOpacity
              style={[styles.submitFeedbackBtn, submittingFeedback && { opacity: 0.6 }]}
              onPress={handleSendFeedback}
              disabled={submittingFeedback}
            >
              <Ionicons name="send" size={14} color="#FFF" />
              <Text style={styles.submitFeedbackText}>
                {submittingFeedback ? 'Posting...' : 'Post Anonymous Feedback'}
              </Text>
            </TouchableOpacity>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#F8F9FA', paddingTop: 44, paddingHorizontal: 12 },
  titleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 },
  titleLeft: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  title: { fontSize: 16, fontWeight: '800', color: '#1A1A24' },
  markAllSeenBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#F0FDF4',
    borderWidth: 1,
    borderColor: '#DCFCE7',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: RADIUS.full,
  },
  markAllSeenText: { fontSize: 10, fontWeight: '700', color: COLORS.primary },
  filterBarWrapper: { marginBottom: 10 },
  filterScrollContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  filterTab: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
    gap: 3,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.02,
    shadowRadius: 1,
    elevation: 1,
  },
  filterTabActive: {
    backgroundColor: '#1E293B',
    borderColor: '#1E293B',
  },
  filterTabText: {
    fontSize: 10.5,
    fontWeight: '700',
    color: '#64748B',
  },
  filterTabTextActive: {
    color: '#FFFFFF',
  },
  tabCountBadge: {
    backgroundColor: '#EF4444',
    minWidth: 15,
    height: 15,
    borderRadius: 7.5,
    paddingHorizontal: 3,
    justifyContent: 'center',
    alignItems: 'center',
    marginLeft: 1,
  },
  tabCountBadgeActive: {
    backgroundColor: '#EF4444',
    borderWidth: 1,
    borderColor: '#FFFFFF',
  },
  tabCountBadgeText: {
    color: '#FFFFFF',
    fontSize: 9,
    fontWeight: '800',
    lineHeight: 11,
  },
  tabCountBadgeTextActive: {
    color: '#FFFFFF',
  },
  unseenBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: RADIUS.full,
    gap: 4,
    marginRight: 6,
  },
  unseenDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: '#EF4444',
  },
  unseenBadgeText: {
    fontSize: 9,
    fontWeight: '800',
    color: '#DC2626',
    letterSpacing: 0.5,
  },
  emptyIconCircle: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: '#F8F9FA',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 4,
  },
  emptyCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: RADIUS.sm,
    padding: 24,
    alignItems: 'center',
    marginTop: 20,
    borderWidth: 1,
    borderColor: '#ECECEC',
  },
  emptyTitle: { fontSize: 14, fontWeight: '700', color: '#1A1A24', marginTop: 8 },
  emptySub: { fontSize: 11, color: '#7E7E8F', textAlign: 'center', marginTop: 4, lineHeight: 16 },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: RADIUS.sm,
    padding: 10,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: '#EFEFEF',
  },
  cardHeader: { flexDirection: 'row', alignItems: 'center', marginBottom: 6 },
  avatar: { fontSize: 24, marginRight: 8 },
  headerInfo: { flex: 1 },
  usernameRow: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  username: { fontSize: 12, fontWeight: '700', color: '#1A1A24' },
  time: { fontSize: 9, color: '#7E7E8F', marginTop: 1 },
  creditsPill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#E8F5E9',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: RADIUS.full,
    gap: 2,
  },
  creditsPillPending: {
    backgroundColor: '#FFFBEB',
  },
  creditsText: { color: COLORS.primary, fontWeight: '800', fontSize: 10 },
  taskRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 6 },
  iconBox: {
    width: 28,
    height: 28,
    borderRadius: 6,
    backgroundColor: '#F3F8F5',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 8,
  },
  taskName: { fontSize: 12, fontWeight: '700', color: '#1A1A24' },
  noteBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F8F9FA',
    padding: 6,
    borderRadius: 4,
    marginBottom: 6,
    gap: 4,
  },
  noteText: { fontSize: 10, color: '#4B4B58', flex: 1, fontStyle: 'italic' },
  photoContainer: {
    position: 'relative',
    borderRadius: 6,
    overflow: 'hidden',
    marginBottom: 6,
  },
  photoProof: {
    width: '100%',
    height: 140,
    borderRadius: 6,
    backgroundColor: '#F0F0F2',
  },
  photoBadge: {
    position: 'absolute',
    top: 6,
    left: 6,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.65)',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: RADIUS.full,
    gap: 3,
  },
  photoBadgeText: { fontSize: 9, color: '#FFF', fontWeight: '700' },
  verificationSection: {
    borderTopWidth: 1,
    borderTopColor: '#F5F5F7',
    paddingTop: 6,
    marginBottom: 4,
  },
  pendingVerifyRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  pendingBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFBEB',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: RADIUS.full,
    gap: 4,
    alignSelf: 'flex-start',
  },
  pendingText: { fontSize: 10, color: '#D97706', fontWeight: '700' },
  verifyBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.primary,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: RADIUS.full,
    gap: 3,
  },
  verifyBtnText: { color: '#FFF', fontSize: 10, fontWeight: '700' },
  verifiedRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  verifiedText: { fontSize: 10, color: COLORS.success, fontWeight: '700' },
  footerRightActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  choreDeleteIconBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#FFF1F2',
    borderWidth: 1,
    borderColor: '#FECDD3',
    width: 24,
    height: 24,
    borderRadius: RADIUS.full,
  },
  floatingFeedbackWrapper: {
    marginVertical: 4,
    gap: 4,
  },
  floatingFeedbackBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F0FDF4',
    borderWidth: 1,
    borderColor: '#BBF7D0',
    borderRadius: RADIUS.full,
    paddingHorizontal: 8,
    paddingVertical: 3,
    gap: 5,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.04,
    shadowRadius: 2,
    elevation: 1,
  },
  floatingTag: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: COLORS.primary,
    width: 18,
    height: 18,
    borderRadius: 9,
  },
  floatingFeedbackQuote: {
    fontSize: 10,
    color: '#1E293B',
    fontWeight: '600',
    flex: 1,
    fontStyle: 'italic',
  },
  floatingFeedbackTime: { fontSize: 8, color: '#94A3B8' },
  cardBottomRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 6,
    paddingTop: 6,
    borderTopWidth: 1,
    borderTopColor: '#F0F0F2',
  },
  reactionsBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  reactionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F8F9FA',
    borderWidth: 1,
    borderColor: '#EFEFEF',
    borderRadius: RADIUS.full,
    paddingHorizontal: 6,
    paddingVertical: 3,
    gap: 2,
  },
  reactionBtnActive: {
    backgroundColor: '#E8F5E9',
    borderColor: COLORS.primary,
  },
  reactionEmoji: { fontSize: 13 },
  reactionCount: { fontSize: 10, fontWeight: '700', color: '#7E7E8F' },
  reactionCountActive: { color: COLORS.primary, fontWeight: '800' },
  anonActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F0FDF4',
    borderWidth: 1,
    borderColor: '#DCFCE7',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: RADIUS.full,
    gap: 3,
  },
  anonActionText: { fontSize: 10, fontWeight: '700', color: COLORS.primary },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'center', padding: 16 },
  modalCard: { backgroundColor: '#FFFFFF', borderRadius: RADIUS.sm, padding: 14 },
  modalHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 },
  modalTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  modalTitle: { fontSize: 13, fontWeight: '800', color: '#1A1A24' },
  anonNotice: { fontSize: 10, color: '#7E7E8F', marginBottom: 8, lineHeight: 14 },
  feedbackInput: {
    backgroundColor: '#F9F9FB',
    borderWidth: 1,
    borderColor: '#ECECEC',
    borderRadius: 4,
    padding: 8,
    height: 70,
    color: '#1A1A24',
    fontSize: 11,
    textAlignVertical: 'top',
    marginBottom: 10,
  },
  submitFeedbackBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: COLORS.primary,
    borderRadius: RADIUS.sm,
    paddingVertical: 9,
    gap: 4,
  },
  submitFeedbackText: { color: '#FFF', fontSize: 11, fontWeight: '700' },

  // Leave Request Specific Card Styles
  leaveCard: {
    borderColor: '#BAE6FD',
    backgroundColor: '#F0F9FF',
  },
  leaveCardApproved: {
    borderColor: '#BBF7D0',
    backgroundColor: '#F0FDF4',
  },
  leavePillTag: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#E0F2FE',
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: RADIUS.full,
    gap: 3,
  },
  leavePillText: { fontSize: 8, fontWeight: '800', color: '#0284C7' },
  leaveCreditsPill: {
    backgroundColor: '#E0F2FE',
  },
  leaveDetailsBox: {
    backgroundColor: '#FFFFFF',
    borderRadius: 6,
    padding: 8,
    marginVertical: 6,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 4,
  },
  leaveDetailRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  leaveDetailLabel: {
    fontSize: 10,
    fontWeight: '700',
    color: '#475569',
  },
  leaveDetailValue: {
    fontSize: 10,
    color: '#0F172A',
    fontWeight: '600',
    flex: 1,
  },
  leaveStatusSection: {
    borderTopWidth: 1,
    borderTopColor: '#E2E8F0',
    paddingTop: 6,
    gap: 6,
  },
  leaveApprovedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  leaveApprovedText: {
    fontSize: 10,
    color: COLORS.success,
    fontWeight: '800',
  },
  leavePendingRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  approveLeaveBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#0284C7',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: RADIUS.full,
    gap: 3,
  },
  alreadyApprovedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#DCFCE7',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: RADIUS.full,
    gap: 2,
  },
  alreadyApprovedText: {
    fontSize: 9,
    fontWeight: '700',
    color: COLORS.success,
  },
  deleteLeaveBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-end',
    backgroundColor: '#FFF1F2',
    borderWidth: 1,
    borderColor: '#FECDD3',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: RADIUS.full,
    gap: 3,
    marginTop: 2,
  },
  deleteLeaveBtnText: {
    fontSize: 9,
    fontWeight: '700',
    color: COLORS.error,
  },

  // Anonymous Complaint Specific Card Styles
  complaintCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#FEE2E2',
    borderLeftWidth: 4,
    borderLeftColor: '#E11D48',
    padding: 12,
    marginHorizontal: 12,
    marginBottom: 10,
    shadowColor: '#E11D48',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.05,
    shadowRadius: 6,
    elevation: 2,
  },
  complaintCardUpheld: {
    borderLeftColor: '#DC2626',
    borderColor: '#FCA5A5',
    backgroundColor: '#FFFDFD',
  },
  complaintHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  complaintAvatarCircle: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#FFF1F2',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#FFE4E6',
  },
  complaintAvatarText: {
    fontSize: 18,
  },
  complaintHeaderInfo: {
    flex: 1,
    marginLeft: 8,
  },
  complaintHeaderTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    
  },
  complaintUsername: {
    fontSize: 12,
    fontWeight: '800',
    color: '#E11D48',
  },
  complaintAnonPill: {
    backgroundColor: '#FFE4E6',
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
    marginLeft: 6,
  },
  complaintAnonPillText: {
    fontSize: 7.5,
    fontWeight: '800',
    color: '#E11D48',
    textTransform: 'uppercase',
  },
  complaintTimeAndCat: {
    fontSize: 9.5,
    color: '#64748B',
    fontWeight: '500',
    marginTop: 1,
  },
  complaintPenaltyBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: '#FFF1F2',
    borderWidth: 1,
    borderColor: '#FECDD3',
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 10,
  },
  complaintPenaltyBadgeUpheld: {
    backgroundColor: '#FEF2F2',
    borderColor: '#FCA5A5',
  },
  complaintPenaltyText: {
    fontSize: 9.5,
    fontWeight: '800',
    color: '#E11D48',
  },
  complaintAccusedBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 5,
    marginTop: 8,
    marginBottom: 6,
  },
  complaintAccusedLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  complaintAccusedLabel: {
    fontSize: 10.5,
    fontWeight: '600',
    color: '#475569',
  },
  complaintAccusedPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 10,
  },
  complaintAccusedAvatar: {
    fontSize: 12,
  },
  complaintAccusedName: {
    fontSize: 10.5,
    fontWeight: '800',
    color: '#0F172A',
  },
  complaintAccusedYou: {
    fontSize: 9.5,
    fontWeight: '700',
    color: '#E11D48',
  },
  complaintContentBox: {
    marginVertical: 4,
  },
  complaintTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#1E293B',
    lineHeight: 18,
    
  },
  complaintDetails: {
    fontSize: 11,
    color: '#64748B',
    lineHeight: 15,
    marginTop: 3,
    fontStyle: 'italic',
  },
  complaintProgressSection: {
    marginTop: 6,
    marginBottom: 6,
  },
  complaintProgressHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 3,
  },
  complaintProgressLabel: {
    fontSize: 9.5,
    fontWeight: '700',
    color: '#475569',
  },
  complaintProgressPct: {
    fontSize: 9.5,
    fontWeight: '800',
    color: '#E11D48',
  },
  complaintProgressBarTrack: {
    height: 4,
    backgroundColor: '#F1F5F9',
    borderRadius: 2,
    overflow: 'hidden',
  },
  complaintProgressBarFill: {
    height: '100%',
    backgroundColor: '#E11D48',
    borderRadius: 2,
  },
  complaintUpheldBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECDD3',
    borderRadius: 6,
    padding: 6,
    marginVertical: 6,
  },
  complaintUpheldBannerText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#991B1B',
    flex: 1,
  },
  complaintFooterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderTopWidth: 1,
    borderTopColor: '#F1F5F9',
    paddingTop: 8,
    marginTop: 4,
  },
  complaintFooterLeft: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  complaintFooterRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  complaintUpvoteBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#E11D48',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
  },
  complaintUpvoteBtnText: {
    fontSize: 10.5,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  complaintPillClosed: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: '#F1F5F9',
    paddingHorizontal: 7,
    paddingVertical: 3.5,
    borderRadius: 6,
  },
  complaintPillClosedText: {
    fontSize: 9.5,
    fontWeight: '700',
    color: '#64748B',
  },
  complaintPillAccused: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: '#FEF3C7',
    paddingHorizontal: 7,
    paddingVertical: 3.5,
    borderRadius: 6,
  },
  complaintPillAccusedText: {
    fontSize: 9.5,
    fontWeight: '700',
    color: '#B45309',
  },
  complaintPillReporter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: '#F3E8FF',
    paddingHorizontal: 7,
    paddingVertical: 3.5,
    borderRadius: 6,
  },
  complaintPillReporterText: {
    fontSize: 9.5,
    fontWeight: '700',
    color: '#7E22CE',
  },
  complaintPillVoted: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: '#ECFDF5',
    paddingHorizontal: 7,
    paddingVertical: 3.5,
    borderRadius: 6,
  },
  complaintPillVotedText: {
    fontSize: 9.5,
    fontWeight: '700',
    color: '#059669',
  },
  complaintWithdrawBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: '#FFF1F2',
    borderWidth: 1,
    borderColor: '#FECDD3',
    paddingHorizontal: 7,
    paddingVertical: 3.5,
    borderRadius: 6,
  },
  complaintWithdrawBtnText: {
    fontSize: 9.5,
    fontWeight: '700',
    color: '#E11D48',
  },
  complaintFeedbackBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    paddingHorizontal: 7,
    paddingVertical: 3.5,
    borderRadius: 6,
  },
  complaintFeedbackBtnText: {
    fontSize: 9.5,
    fontWeight: '700',
    color: '#475569',
  },
  sundayCard: {
    borderColor: '#F59E0B',
    borderWidth: 1.5,
    backgroundColor: '#FFFDF7',
    padding: 14,
  },
  sundayHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 10,
  },
  sundayTrophyCircle: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: '#FEF3C7',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 10,
  },
  sundayHeaderInfo: {
    flex: 1,
  },
  sundayTagRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sundayTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#1E293B',
  },
  sundayTag: {
    backgroundColor: '#FEF3C7',
    paddingHorizontal: 7,
    paddingVertical: 2.5,
    borderRadius: 6,
  },
  sundayTagText: {
    fontSize: 9.5,
    fontWeight: '800',
    color: '#D97706',
  },
  sundayTime: {
    fontSize: 11,
    color: '#64748B',
    marginTop: 2,
  },
  sundayBanner: {
    backgroundColor: '#FEF9C3',
    padding: 8,
    borderRadius: 8,
    marginBottom: 10,
  },
  sundayBannerText: {
    fontSize: 12,
    color: '#854D0E',
    fontWeight: '600',
  },
  ceremonyBox: {
    borderRadius: 10,
    padding: 10,
    marginBottom: 10,
  },
  winnerBox: {
    backgroundColor: '#FEF3C7',
    borderWidth: 1,
    borderColor: '#FDE68A',
  },
  loserBox: {
    backgroundColor: '#FFF1F2',
    borderWidth: 1,
    borderColor: '#FECDD3',
  },
  ceremonyRoleRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 6,
  },
  ceremonyBadgeWinner: {
    backgroundColor: '#F59E0B',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 4,
  },
  ceremonyBadgeLoser: {
    backgroundColor: '#E11D48',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 4,
  },
  ceremonyBadgeText: {
    fontSize: 10,
    fontWeight: '800',
    color: '#FFF',
  },
  ceremonyBadgeTextLoser: {
    fontSize: 10,
    fontWeight: '800',
    color: '#FFF',
  },
  bonusXpPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: '#FFF',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  bonusXpText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#D97706',
  },
  ceremonyUserRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  ceremonyAvatar: {
    fontSize: 24,
  },
  ceremonyUsername: {
    fontSize: 14,
    fontWeight: '700',
    color: '#0F172A',
  },
  ceremonyStats: {
    fontSize: 12,
    color: '#64748B',
    marginTop: 2,
  },
  prizeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 8,
    paddingTop: 6,
    borderTopWidth: 1,
    borderTopColor: '#FDE68A',
  },
  prizeText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#B45309',
  },
  penaltyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 8,
    paddingTop: 6,
    borderTopWidth: 1,
    borderTopColor: '#FECDD3',
  },
  penaltyText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#BE123C',
  },
  sundayFooter: {
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: '#FDE68A',
    alignItems: 'center',
  },
  sundayFooterText: {
    fontSize: 12,
    color: '#78350F',
    fontWeight: '600',
  },
});
