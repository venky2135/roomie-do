import https from 'https';
import { supabase } from '../supabaseClient';

export interface NotificationCopy {
  title: string;
  body: string;
  aiGenerated: boolean;
}

export interface PersonalizedUserNudge extends NotificationCopy {
  userId: string;
  username: string;
}

export interface MemberContextSummary {
  id: string;
  username: string;
  weeklyXp: number;
  totalCredits: number;
  level: number;
  streakDays: number;
  hoursSinceActive: number | null;
  streakAtRisk: boolean;
  hoursLeftOnStreak: number | null;
  rank: number;
  xpBehindLeader: number;
  xpBehindNext: number;
  nextRankUsername: string | null;
  runnerUpUsername: string | null;
  xpAheadOfRunnerUp: number;
  choresThisWeek: number;
  isOnLeave: boolean;
}

export interface HouseNotificationContext {
  houseId: string;
  houseName: string;
  bounty: string;
  penalty: string;
  members: MemberContextSummary[];
  pendingVerificationTasks: { logId: string; taskName: string; username: string; userId: string }[];
  openBounties: { title: string; bountyXp: number; createdByName: string }[];
  uncheckedGroceries: string[];
  neglectedCategories: string[];
}

export type NotificationEventPayload =
  | {
      type: 'chore_logged';
      houseId: string;
      actorUserId: string;
      actorUsername: string;
      taskName: string;
      potentialXp?: number;
      hasPhoto?: boolean;
    }
  | {
      type: 'chore_approved';
      houseId?: string | null;
      workerUserId: string;
      approverUsername: string;
      taskName: string;
      awardXp: number;
    }
  | {
      type: 'peer_nudge';
      houseId: string;
      fromUserId: string;
      fromUsername: string;
      toUserId: string;
      toUsername: string;
    }
  | {
      type: 'marketplace_created';
      houseId: string;
      creatorUsername: string;
      title: string;
      bountyXp: number;
    }
  | {
      type: 'marketplace_claimed';
      houseId?: string | null;
      claimerUsername: string;
      creatorUserId: string;
      title: string;
      bountyXp: number;
    }
  | {
      type: 'leave_requested';
      houseId: string;
      requesterUsername: string;
      durationText: string;
      reason?: string;
    }
  | {
      type: 'leave_approved';
      houseId?: string | null;
      workerUserId: string;
      approverUsername: string;
      isFullyApproved: boolean;
      duration?: string;
    }
  | {
      type: 'complaint_raised';
      houseId: string;
      accusedUsername: string;
      category: string;
      title: string;
    }
  | {
      type: 'complaint_upheld';
      houseId: string;
      accusedUsername: string;
      title?: string;
      streakPenalty: number;
    }
  | {
      type: 'sunday_ceremony';
      houseId: string;
      winnerUsername: string;
      winnerCredits: number;
      winnerChores: number;
      bounty: string;
      loserUsername: string;
      loserCredits: number;
      loserChores: number;
      penalty: string;
      totalHouseChores: number;
    };

const DEFAULT_BOUNTY = 'Winner gets treated to weekend takeout dinner by housemates 🍕';
const DEFAULT_PENALTY = 'Loser does the weekend kitchen deep clean & takes out the trash 🧹';

export class AiNotificationService {
  private static warnedMissingKey = false;

  static isConfigured(): boolean {
    return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
  }

  private static getModel(): string {
    return (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
  }

  /**
   * Convert a Date to YYYY-MM-DD in IST (UTC+5:30) for leave comparison.
   */
  private static toIstDateString(d: Date = new Date()): string {
    const ist = new Date(d.getTime() + 5.5 * 3600 * 1000);
    return ist.toISOString().slice(0, 10);
  }

  /**
   * Gather live house & member context from Supabase for hyper-personalized notifications.
   */
  static async buildHouseContext(houseId: string): Promise<HouseNotificationContext | null> {
    try {
      const weekAgoIso = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();

      const [houseRes, membersRes, templatesRes, groceriesRes] = await Promise.all([
        supabase.from('houses').select('id, name').eq('id', houseId).maybeSingle(),
        supabase
          .from('profiles')
          .select('id, username, weekly_xp, total_credits, level, streak_days, last_active_at')
          .eq('house_id', houseId),
        supabase
          .from('task_templates')
          .select('id, name, icon, category, base_credits, is_active')
          .eq('house_id', houseId),
        supabase
          .from('grocery_items')
          .select('name')
          .eq('house_id', houseId)
          .eq('is_checked', false)
          .order('created_at', { ascending: false })
          .limit(5),
      ]);

      const membersRaw = membersRes.data || [];
      if (membersRaw.length === 0) return null;

      const memberIds = membersRaw.map((m) => m.id);
      const memberNameById: Record<string, string> = {};
      membersRaw.forEach((m) => {
        memberNameById[m.id] = m.username;
      });

      const { data: recentLogs } = await supabase
        .from('task_logs')
        .select('id, user_id, task_id, credits_awarded, notes, completed_at')
        .in('user_id', memberIds)
        .gte('completed_at', weekAgoIso)
        .order('completed_at', { ascending: false });

      const templates = templatesRes.data || [];
      const templateById: Record<string, { name: string; category: string; base_credits: number }> = {};
      let bounty = DEFAULT_BOUNTY;
      let penalty = DEFAULT_PENALTY;
      const openBounties: { title: string; bountyXp: number; createdByName: string }[] = [];
      const activeRegularCategories = new Set<string>();

      for (const t of templates) {
        templateById[t.id] = {
          name: t.name,
          category: t.category || 'General',
          base_credits: t.base_credits || 20,
        };

        if (t.category === 'WeeklyStakes') {
          try {
            const parsed = JSON.parse(t.name);
            if (parsed?.bounty) bounty = String(parsed.bounty).trim();
            if (parsed?.penalty) penalty = String(parsed.penalty).trim();
          } catch {}
        } else if (t.category === 'Marketplace' && t.is_active) {
          try {
            const meta = JSON.parse(t.icon);
            if (!meta?.status || meta.status === 'open') {
              openBounties.push({
                title: t.name,
                bountyXp: t.base_credits || 25,
                createdByName: meta?.createdByName || 'a roommate',
              });
            }
          } catch {
            openBounties.push({
              title: t.name,
              bountyXp: t.base_credits || 25,
              createdByName: 'a roommate',
            });
          }
        } else if (
          t.is_active &&
          !['Marketplace', 'Leave', 'WeeklyStakes', 'Complaint', 'WeeklyAwards'].includes(t.category || '')
        ) {
          activeRegularCategories.add(t.category || 'General');
        }
      }

      const todayIst = this.toIstDateString();
      const onLeaveUserIds = new Set<string>();
      const pendingVerificationTasks: { logId: string; taskName: string; username: string; userId: string }[] = [];
      const completedChoresCount: Record<string, number> = {};
      const completedCategories = new Set<string>();

      for (const log of recentLogs || []) {
        const tmpl = templateById[log.task_id];
        let parsed: any = null;
        if (log.notes) {
          try {
            parsed = JSON.parse(log.notes);
          } catch {}
        }

        if (parsed?.type === 'leave_request' && parsed?.status === 'approved') {
          const start = typeof parsed.startDate === 'string' ? parsed.startDate.slice(0, 10) : null;
          let end = typeof parsed.endDate === 'string' ? parsed.endDate.slice(0, 10) : start;
          if (start && !end && parsed.duration) {
            const days = parseInt(String(parsed.duration), 10);
            if (!isNaN(days) && days > 0) {
              const d = new Date(start + 'T00:00:00Z');
              d.setUTCDate(d.getUTCDate() + days - 1);
              end = d.toISOString().slice(0, 10);
            }
          }
          if (start && end && todayIst >= start && todayIst <= end) {
            onLeaveUserIds.add(log.user_id);
          }
          continue;
        }

        if (parsed?.type === 'anonymous_complaint' || parsed?.type === 'weekly_announcement') {
          continue;
        }

        if (parsed?.status === 'pending_verification') {
          pendingVerificationTasks.push({
            logId: log.id,
            taskName: tmpl?.name || 'a chore',
            username: memberNameById[log.user_id] || 'Roommate',
            userId: log.user_id,
          });
          continue;
        }

        completedChoresCount[log.user_id] = (completedChoresCount[log.user_id] || 0) + 1;
        if (tmpl?.category) {
          completedCategories.add(tmpl.category);
        }
      }

      const neglectedCategories = Array.from(activeRegularCategories).filter(
        (cat) => !completedCategories.has(cat)
      );

      // Sort members by weekly_xp descending for rankings
      const sorted = [...membersRaw].sort((a, b) => (b.weekly_xp || 0) - (a.weekly_xp || 0));
      const leaderXp = sorted[0]?.weekly_xp || 0;
      const runnerUp = sorted.length > 1 ? sorted[1] : null;
      const nowMs = Date.now();

      const members: MemberContextSummary[] = sorted.map((m, idx) => {
        const weeklyXp = m.weekly_xp || 0;
        const streakDays = m.streak_days || 0;
        const lastActiveMs = m.last_active_at ? new Date(m.last_active_at).getTime() : null;
        const hoursSinceActive =
          lastActiveMs && !isNaN(lastActiveMs)
            ? Math.round(((nowMs - lastActiveMs) / 3600000) * 10) / 10
            : null;

        // Streaks expire after 36h in creditService
        const hoursLeftOnStreak =
          streakDays > 0 && hoursSinceActive !== null && hoursSinceActive < 36
            ? Math.max(0, Math.round((36 - hoursSinceActive) * 10) / 10)
            : null;
        const streakAtRisk =
          streakDays > 0 && hoursLeftOnStreak !== null && hoursLeftOnStreak <= 12 && hoursLeftOnStreak > 0;

        const aboveMember = idx > 0 ? sorted[idx - 1] : null;

        return {
          id: m.id,
          username: m.username,
          weeklyXp,
          totalCredits: m.total_credits || 0,
          level: m.level || 1,
          streakDays,
          hoursSinceActive,
          streakAtRisk,
          hoursLeftOnStreak,
          rank: idx + 1,
          xpBehindLeader: Math.max(0, leaderXp - weeklyXp),
          xpBehindNext: aboveMember ? Math.max(0, (aboveMember.weekly_xp || 0) - weeklyXp) : 0,
          nextRankUsername: aboveMember ? aboveMember.username : null,
          runnerUpUsername: idx === 0 && runnerUp ? runnerUp.username : null,
          xpAheadOfRunnerUp: idx === 0 && runnerUp ? Math.max(0, weeklyXp - (runnerUp.weekly_xp || 0)) : 0,
          choresThisWeek: completedChoresCount[m.id] || 0,
          isOnLeave: onLeaveUserIds.has(m.id),
        };
      });

      return {
        houseId,
        houseName: houseRes.data?.name || 'Your House',
        bounty,
        penalty,
        members,
        pendingVerificationTasks: pendingVerificationTasks.slice(0, 4),
        openBounties: openBounties.slice(0, 4),
        uncheckedGroceries: (groceriesRes.data || []).map((g) => g.name),
        neglectedCategories,
      };
    } catch (err) {
      console.warn('[AiNotificationService] Failed to build house context:', err);
      return null;
    }
  }

  /**
   * Low-level HTTPS call to Google Gemini generateContent endpoint returning structured JSON.
   * Automatically retries once with `gemini-flash-lite-latest` if the configured model returns 404.
   */
  private static async callGeminiJson<T>(
    systemInstruction: string,
    userPrompt: string,
    timeoutMs: number = 8000,
    modelOverride?: string
  ): Promise<T | null> {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      if (!this.warnedMissingKey) {
        console.warn(
          '[AiNotificationService] GEMINI_API_KEY is not set. Using smart context fallback templates.'
        );
        this.warnedMissingKey = true;
      }
      return null;
    }

    const model = modelOverride || this.getModel();
    const requestBody = JSON.stringify({
      systemInstruction: {
        parts: [{ text: systemInstruction }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: userPrompt }],
        },
      ],
      generationConfig: {
        temperature: 0.85,
        maxOutputTokens: 1200,
        responseMimeType: 'application/json',
      },
    });

    const result = await new Promise<{ statusCode: number; raw: string } | null>((resolve) => {
      const req = https.request(
        {
          hostname: 'generativelanguage.googleapis.com',
          path: `/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(requestBody),
          },
        },
        (res) => {
          let raw = '';
          res.on('data', (chunk) => {
            raw += chunk;
          });
          res.on('end', () => {
            resolve({ statusCode: res.statusCode || 0, raw });
          });
        }
      );

      req.on('error', (err) => {
        console.warn('[AiNotificationService] Gemini request error:', err.message);
        resolve(null);
      });

      req.setTimeout(timeoutMs, () => {
        console.warn(`[AiNotificationService] Gemini request timed out after ${timeoutMs}ms`);
        req.destroy();
        resolve(null);
      });

      req.write(requestBody);
      req.end();
    });

    if (!result) return null;

    if (result.statusCode === 404 && model !== 'gemini-flash-lite-latest') {
      console.warn(
        `[AiNotificationService] Model "${model}" returned 404; retrying with gemini-flash-lite-latest...`
      );
      return this.callGeminiJson<T>(
        systemInstruction,
        userPrompt,
        timeoutMs,
        'gemini-flash-lite-latest'
      );
    }

    if (result.statusCode < 200 || result.statusCode >= 300) {
      console.warn(
        `[AiNotificationService] Gemini HTTP ${result.statusCode}: ${result.raw.slice(0, 220)}`
      );
      return null;
    }

    try {
      const envelope = JSON.parse(result.raw);
      const parts: any[] = envelope?.candidates?.[0]?.content?.parts || [];
      const textPart = parts
        .filter((p) => !p?.thought && typeof p?.text === 'string')
        .pop();
      const text: string | undefined = textPart?.text;
      if (!text) return null;

      const cleaned = text
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '');
      return JSON.parse(cleaned) as T;
    } catch (parseErr) {
      console.warn('[AiNotificationService] Failed to parse Gemini JSON response:', parseErr);
      return null;
    }
  }

  private static sanitizeCopy(
    candidate: { title?: unknown; body?: unknown } | null | undefined
  ): { title: string; body: string } | null {
    if (!candidate || typeof candidate.title !== 'string' || typeof candidate.body !== 'string') {
      return null;
    }
    const title = candidate.title.trim().slice(0, 75);
    const body = candidate.body.trim().slice(0, 180);
    if (!title || !body) return null;
    return { title, body };
  }

  /**
   * Generate per-user personalized Zomato/Duolingo-style daily push nudges for an entire house in 1 batched Gemini call.
   * Automatically skips roommates who are currently on approved active leave!
   */
  static async generatePersonalizedHouseNudges(params: {
    houseId: string;
    slotName: string;
    excludeUserIds?: string[];
  }): Promise<PersonalizedUserNudge[]> {
    const ctx = await this.buildHouseContext(params.houseId);
    if (!ctx || ctx.members.length === 0) return [];

    const excluded = new Set(params.excludeUserIds || []);
    const recipients = ctx.members.filter((m) => !excluded.has(m.id) && !m.isOnLeave);
    if (recipients.length === 0) return [];

    const systemPrompt = [
      'You are RoomieBot, the witty Zomato & Duolingo-inspired push notification copywriter for RoomieDo (a gamified roommate chores app).',
      'Write ONE hyper-personalized mobile push notification per target roommate using their exact stats, rank, streak, XP gap, pending verifications, open bounties, or weekly stakes.',
      'Rules:',
      '- Keep `title` punchy (max 52 chars, include 1-2 fitting emojis).',
      '- Keep `body` snappy and specific (max 135 chars, mention real numbers, usernames, chores, or prizes).',
      '- Playful, clever banter—never mean, abusive, or toxic.',
      '- Vary angles across roommates: protect a streak at risk, overtake the person right ahead, defend #1 for the weekly bounty, escape last place penalty, claim an open bounty, or approve a waiting chore.',
      '- Respond ONLY with JSON: { "nudges": [ { "userId": "<id>", "title": "<title>", "body": "<body>" } ] }',
    ].join('\n');

    const userPrompt = JSON.stringify({
      slot: params.slotName,
      houseName: ctx.houseName,
      weeklyBountyForWinner: ctx.bounty,
      weeklyPenaltyForLastPlace: ctx.penalty,
      totalMembers: ctx.members.length,
      pendingVerificationsInFeed: ctx.pendingVerificationTasks.map((p) => ({
        loggedBy: p.username,
        loggedById: p.userId,
        task: p.taskName,
      })),
      openMarketplaceBounties: ctx.openBounties,
      neglectedChoreCategoriesThisWeek: ctx.neglectedCategories,
      uncheckedGroceryCount: ctx.uncheckedGroceries.length,
      targetRoommates: recipients.map((m) => ({
        userId: m.id,
        username: m.username,
        rank: m.rank,
        isLastPlace: ctx.members.length > 1 && m.rank === ctx.members.length,
        weeklyXp: m.weeklyXp,
        xpBehindNextRank: m.xpBehindNext,
        nextRankUsername: m.nextRankUsername,
        xpAheadOfRunnerUp: m.xpAheadOfRunnerUp,
        runnerUpUsername: m.runnerUpUsername,
        streakDays: m.streakDays,
        streakAtRisk: m.streakAtRisk,
        hoursLeftOnStreak: m.hoursLeftOnStreak,
        choresCompletedThisWeek: m.choresThisWeek,
      })),
    });

    const aiRes = await this.callGeminiJson<{
      nudges?: Array<{ userId?: string; title?: string; body?: string }>;
    }>(systemPrompt, userPrompt);

    const aiByUserId = new Map<string, { title: string; body: string }>();
    if (Array.isArray(aiRes?.nudges)) {
      for (const item of aiRes.nudges) {
        if (typeof item?.userId === 'string') {
          const clean = this.sanitizeCopy(item);
          if (clean) aiByUserId.set(item.userId, clean);
        }
      }
    }

    return recipients.map((member) => {
      const aiCopy = aiByUserId.get(member.id);
      if (aiCopy) {
        return {
          userId: member.id,
          username: member.username,
          title: aiCopy.title,
          body: aiCopy.body,
          aiGenerated: true,
        };
      }
      const fallback = this.buildSmartFallbackNudge(member, ctx);
      return {
        userId: member.id,
        username: member.username,
        ...fallback,
        aiGenerated: false,
      };
    });
  }

  /**
   * Smart context-aware fallback nudge per roommate when Gemini is unconfigured or unreachable.
   */
  private static buildSmartFallbackNudge(
    member: MemberContextSummary,
    ctx: HouseNotificationContext
  ): { title: string; body: string } {
    const othersPending = ctx.pendingVerificationTasks.find((p) => p.userId !== member.id);

    if (member.streakAtRisk && member.hoursLeftOnStreak !== null) {
      return {
        title: `🔥 ${member.streakDays}-day streak on thin ice!`,
        body: `Hey ${member.username}, ~${Math.ceil(member.hoursLeftOnStreak)}h left to save your streak! Knock out one quick chore now.`,
      };
    }

    if (othersPending) {
      return {
        title: `🧹 ${othersPending.username} is waiting on a verdict!`,
        body: `Approve "${othersPending.taskName}" in Live Feed—then log a chore yourself to climb the board!`,
      };
    }

    if (ctx.openBounties.length > 0) {
      const b = ctx.openBounties[0];
      return {
        title: `💰 +${b.bountyXp} XP bounty just sitting there!`,
        body: `${member.username}, claim "${b.title}" before your roommates snatch those easy credits!`,
      };
    }

    if (member.rank === 1 && member.runnerUpUsername && member.xpAheadOfRunnerUp <= 40) {
      return {
        title: `👑 Heavy is the crown, ${member.username}!`,
        body: `${member.runnerUpUsername} is only ${member.xpAheadOfRunnerUp} XP behind you for Sunday's prize. Pad your lead!`,
      };
    }

    if (member.nextRankUsername && member.xpBehindNext > 0 && member.xpBehindNext <= 50) {
      return {
        title: `🚨 ${member.xpBehindNext} XP to overtake ${member.nextRankUsername}!`,
        body: `One quick chore puts you ahead on the ${ctx.houseName} leaderboard. Make your move!`,
      };
    }

    if (ctx.members.length > 1 && member.rank === ctx.members.length) {
      return {
        title: `🧽 Dodge Sunday penalty alert, ${member.username}!`,
        body: `You're currently in the danger zone for "${ctx.penalty.slice(0, 65)}". Log a chore today!`,
      };
    }

    return {
      title: `✨ ${ctx.houseName} check-in, ${member.username}!`,
      body: `Grab a quick 5-minute chore to stack XP toward "${ctx.bounty.slice(0, 65)}"!`,
    };
  }

  /**
   * Generate an AI-personalized notification for real-time app events (chores, peer nudges, bounties, leaves, complaints, Sunday awards).
   */
  static async generateEventNotification(event: NotificationEventPayload): Promise<NotificationCopy> {
    const fallback = this.buildFallbackEventNotification(event);

    let houseId = 'houseId' in event ? event.houseId || null : null;
    if (!houseId && 'workerUserId' in event && event.workerUserId) {
      const { data: prof } = await supabase
        .from('profiles')
        .select('house_id')
        .eq('id', event.workerUserId)
        .maybeSingle();
      houseId = prof?.house_id || null;
    } else if (!houseId && event.type === 'marketplace_claimed' && event.creatorUserId) {
      const { data: prof } = await supabase
        .from('profiles')
        .select('house_id')
        .eq('id', event.creatorUserId)
        .maybeSingle();
      houseId = prof?.house_id || null;
    }

    if (!this.isConfigured()) {
      return fallback;
    }

    const ctx = houseId ? await this.buildHouseContext(houseId) : null;

    const systemPrompt = [
      'You are RoomieBot, the witty push notification copywriter for RoomieDo (a gamified roommate chores app).',
      'Craft ONE mobile push notification for the given real-time household event.',
      'Guidelines by event type:',
      '- chore_logged: The actor just logged a chore that is PENDING roommate verification—playfully tell housemates what they finished and nudge them to tap to review & approve it so the actor gets their XP!',
      '- chore_approved / peer_nudge / marketplace_created / marketplace_claimed / sunday_ceremony: Zomato/Duolingo-style witty, energetic, playful rivalry using live leaderboard ranks, XP, streaks, or weekly stakes when relevant.',
      '- leave_requested / leave_approved: Warm, supportive, and lighthearted.',
      '- complaint_raised / complaint_upheld: Diplomatic, neutral-playful referee tone that keeps roommate peace and avoids sounding toxic or accusatory, while clearly stating the vote/outcome.',
      'Strict constraints:',
      '- `title`: max 55 chars, 1-2 emojis.',
      '- `body`: max 145 chars, crystal clear about WHO did WHAT so the notification remains actionable.',
      '- Respond ONLY with JSON: { "title": "...", "body": "..." }',
    ].join('\n');

    const compactHouseSnapshot = ctx
      ? {
          houseName: ctx.houseName,
          weeklyBounty: ctx.bounty,
          weeklyPenalty: ctx.penalty,
          standings: ctx.members.map((m) => ({
            username: m.username,
            rank: m.rank,
            weeklyXp: m.weeklyXp,
            streakDays: m.streakDays,
          })),
        }
      : null;

    const aiRes = await this.callGeminiJson<{ title?: string; body?: string }>(
      systemPrompt,
      JSON.stringify({ event, houseSnapshot: compactHouseSnapshot })
    );

    const clean = this.sanitizeCopy(aiRes);
    if (!clean) {
      return fallback;
    }

    return {
      title: clean.title,
      body: clean.body,
      aiGenerated: true,
    };
  }

  /**
   * Reliable fallback copy for every real-time event if Gemini is unavailable.
   */
  private static buildFallbackEventNotification(event: NotificationEventPayload): NotificationCopy {
    switch (event.type) {
      case 'chore_logged':
        return {
          title: 'Chore Awaiting Approval 🧹',
          body: `${event.actorUsername} completed "${event.taskName}". Tap to review and approve!`,
          aiGenerated: false,
        };
      case 'chore_approved':
        return {
          title: 'Chore Approved! 🎉',
          body: `${event.approverUsername} approved your chore "${event.taskName}". +${event.awardXp} XP awarded!`,
          aiGenerated: false,
        };
      case 'peer_nudge':
        return {
          title: `Roomie Nudge from ${event.fromUsername}! 👋`,
          body: `${event.fromUsername} sent you a nudge, ${event.toUsername}—time to log a quick chore!`,
          aiGenerated: false,
        };
      case 'marketplace_created':
        return {
          title: '💰 New Chore Bounty Live!',
          body: `"${event.title}" is up for grabs for +${event.bountyXp} XP! Who's claiming it? ⚡`,
          aiGenerated: false,
        };
      case 'marketplace_claimed':
        return {
          title: '⚡ Bounty Claimed!',
          body: `${event.claimerUsername} claimed your chore "${event.title}" for +${event.bountyXp} XP! 🎯`,
          aiGenerated: false,
        };
      case 'leave_requested':
        return {
          title: '🏖️ Roomie Leave Request',
          body: `${event.requesterUsername} requested ${event.durationText} off${
            event.reason ? ` ("${event.reason}")` : ''
          }. Tap to review in Live Feed!`,
          aiGenerated: false,
        };
      case 'leave_approved':
        return {
          title: event.isFullyApproved ? '🎉 Leave Fully Approved!' : '👍 Leave Vote Received!',
          body: event.isFullyApproved
            ? `Your ${event.duration ? event.duration + '-day ' : ''}leave is officially approved by the house! Enjoy your break! 🏖️`
            : `${event.approverUsername} voted to approve your leave request. Almost there! 🙌`,
          aiGenerated: false,
        };
      case 'complaint_raised':
        return {
          title: '🤫 Anonymous House Check-In',
          body: `A house check-in was raised regarding ${event.accusedUsername}: "${
            event.title || event.category
          }". Tap to review and vote fairly!`,
          aiGenerated: false,
        };
      case 'complaint_upheld':
        return {
          title: '⚖️ House Vote Concluded',
          body: `Housemates upheld the check-in for ${event.accusedUsername}. -${event.streakPenalty} streaks & -${event.streakPenalty} XP applied.`,
          aiGenerated: false,
        };
      case 'sunday_ceremony':
        return {
          title: '🏆 Sunday Awards Ceremony is Live!',
          body: `👑 Winner: @${event.winnerUsername} (${event.bounty}) | 🧽 Loser: @${event.loserUsername} (${event.penalty})`,
          aiGenerated: false,
        };
    }
  }
}
