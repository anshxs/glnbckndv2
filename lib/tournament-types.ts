export type TournamentType = 'solo' | 'duo' | 'squad';
export type TournamentStatus =
  | 'draft'
  | 'registration'
  | 'registration_closed'
  | 'live'
  | 'completed'
  | 'cancelled';

export type PayoutStatus = 'pending' | 'paid' | 'failed';
export type CheckInStatus = 'not_checked_in' | 'checked_in' | 'ready';
export type EntryType = 'player' | 'team';
export type EntryStatus =
  | 'registered'
  | 'checked_in'
  | 'active'
  | 'qualified'
  | 'eliminated'
  | 'withdrawn';
export type EntrySource =
  | 'registration'
  | 'qualification'
  | 'invitation'
  | 'admin'
  | 'wildcard';
export type MemberRole = 'captain' | 'player' | 'substitute' | 'coach' | 'manager';
export type StageType = 'qualifier' | 'round' | 'semifinal' | 'final' | 'custom';
export type StageStatus = 'draft' | 'pending' | 'open' | 'live' | 'completed' | 'cancelled';
export type GroupStatus =
  | 'pending'
  | 'registration'
  | 'ready'
  | 'live'
  | 'results_pending'
  | 'completed'
  | 'cancelled';
export type GroupEntryStatus =
  | 'assigned'
  | 'checked_in'
  | 'ready'
  | 'playing'
  | 'completed'
  | 'withdrawn'
  | 'disqualified';
export type RoomStatus = 'pending' | 'active' | 'expired' | 'cancelled';

export interface TournamentRecord {
  id: string;
  tournament_name: string;
  description: string | null;
  categories: string;
  type: TournamentType;
  maptype: string | null;
  totalslots: number;
  slotsleft: number;
  tournament_datetime: string;
  entryfee: number;
  prizepool: number;
  image_url: string | null;
  banner_url: string | null;
  prizedistribution: any;
  stream_url: string | null;
  is_big_tournament: boolean;
  results_submitted: boolean;
  payout_status: PayoutStatus;
  moderators: any;
  support_contact: string | null;
  revive_allowed: boolean;
  per_kill: number;
  registration_allowed: boolean;
  organiser_id: string | null;
  organiser_name: string | null;
  organiser_contact: string | null;
  organiser_commission: number | null;
  result_verified: boolean;
  host_notes: string | null;
  tc_color: string | null;
  is_external: boolean;
  external_link: string | null;
  game_id: string | null;
  status: TournamentStatus;
  tournament_format: string | null;
  settings: Record<string, any>;
  current_stage_id: string | null;
  created_at: string;
  updated_at: string;
  game?: {
    id: string;
    name: string;
    icon_url: string | null;
    slug: string | null;
  } | null;
}

export interface RegisterTournamentInput {
  team_id?: string | null;
  team_name?: string | null;
  team_members?: Array<{
    user_id: string;
    username?: string;
    name?: string;
    avatar_url?: string;
    ffuid?: string;
    ffname?: string;
    role?: MemberRole;
  }> | null;
  metadata?: Record<string, any>;
}

export interface TournamentJourneyStep {
  stage_id: string;
  stage_number: number;
  stage_name: string;
  stage_type: StageType;
  group_id: string | null;
  group_name: string | null;
  status: string;
  rank: number | null;
  kills: number;
  placement_points: number;
  total_points: number;
  verified: boolean;
  advancement: {
    advancement_type: string;
    to_stage_name?: string | null;
    status: string;
  } | null;
}
