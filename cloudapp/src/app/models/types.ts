export interface SftpConfig {
  sftpHost: string;
  sftpPort: number;
  sftpUsername: string;
  sftpPassword: string;
  sftpPrivateKey: string;
  sftpPath: string;
  sftpBackendUrl: string;
}

export interface ReportTemplate {
  id: string;
  title: string;
  description?: string;
  titleKey?: string;
  contentType?: 'BIB' | 'IEP' | 'AUTH';
  /** Legacy import only; saved templates always have a single contentType. */
  contentTypes?: string[];
  fields: string;
  excludedFields?: string[];
  calculatedColumns?: CalculatedColumn[];
  filters?: MarcFilter[];
  filterTree?: MarcFilterGroup;
  options?: ReportDefaults;
}

export interface AppConfig extends Partial<SftpConfig> {
  reportTemplates?: ReportTemplate[];
  institutionalTemplates?: ReportTemplate[];
  reportDefaults?: ReportDefaults;
}

export interface AlmaSet {
  id: string;
  name: string;
  description: string;
  type: string;
  contentType: ContentType;
  status: string;
  memberCount: number;
}

export type ContentType = 'BIB' | 'IEP' | 'AUTH' | 'DIGITAL' | string;

export interface AlmaSetMember {
  id: string;
  mms_id?: string;
  bib_id?: string;
  holding_id?: string;
  link?: string;
  description?: string;
  type?: string;
}

export interface AlmaSetsResponse {
  set?: AlmaSetRaw[];
  total_record_count?: string | number;
}

export interface AlmaSetRaw {
  id?: { value?: string } | string;
  name?: string;
  description?: string;
  type?: { value?: string } | string;
  content?: { value?: string } | string;
  content_type?: { value?: string } | string;
  status?: { value?: string } | string;
  number_of_members?: { value?: string | number } | string | number;
  member_count?: { value?: string | number } | string | number;
  members_count?: { value?: string | number } | string | number;
  members?: { value?: string | number } | string | number;
  memberCount?: { value?: string | number } | string | number;
}

export interface AlmaSetMembersResponse {
  member?: AlmaSetMember[];
  total_record_count?: string | number;
}

export interface MarcSubfield {
  code: string;
  value: string;
}

export interface MarcDatafield {
  tag: string;
  ind1?: string;
  ind2?: string;
  subfield: MarcSubfield[];
}

export interface MarcControlfield {
  tag: string;
  value: string;
}

export interface MarcRecord {
  mms_id: string;
  holding_id?: string;
  network_zone_mms_id?: string;
  rec_type: string;
  title: string;
  leader: string;
  controlfields: MarcControlfield[];
  datafields: MarcDatafield[];
}

export interface FieldSpec {
  tag: string;
  subfields: string[] | null;
}

export interface CalculatedColumn {
  id: string;
  label: string;
  expression: string;
}

export type MarcFilterOperator =
  | 'exists'
  | 'not_exists'
  | 'contains'
  | 'not_contains'
  | 'equals'
  | 'not_equals'
  | 'in'
  | 'not_in';

export type MarcFilterJoin = 'AND' | 'OR';

export interface MarcFilter {
  id: string;
  enabled: boolean;
  joinWith?: MarcFilterJoin;
  group?: string;
  tag: string;
  subfields: string;
  indicators: string;
  operator: MarcFilterOperator;
  value: string;
  start?: number | null;
  end?: number | null;
  repeatMin?: number | null;
  matchMode?: 'any' | 'all' | 'joined';
}

export interface MarcFilterReference {
  filterId: string;
  joinWith?: MarcFilterJoin;
}

export interface MarcFilterGroup {
  id: string;
  operator: MarcFilterJoin;
  joinWith?: MarcFilterJoin;
  children: Array<MarcFilterGroup | MarcFilterReference>;
}

export interface ReportOptions {
  includeIndicators: boolean;
  subfieldSep: string;
  multiSep: string;
}

export type OutputFormat = 'csv' | 'tsv' | 'txt';

export interface GeneratedFile {
  name: string;
  content: string;
  batch: number;
  rows: number;
  uploaded?: boolean;
  uploadError?: string;
  localCleared?: boolean;
  bytes?: number;
}

export interface ReportRow {
  mms_id: string;
  holding_id?: string;
  network_zone_mms_id?: string;
  rec_type: string;
  title: string;
  values: string[];
}

export interface ReportError {
  memberId: string;
  recordType: string;
  message: string;
  member?: AlmaSetMember;
}

export interface MarcStat {
  label: string;
  matched: number;
  total: number;
  percent: number;
}

export type ReportMode = 'rows' | 'unique' | 'frequency' | 'duplicates';

export interface ReportDefaults {
  filterGroupsJoin?: MarcFilterJoin;
  holdingsMode?: 'members' | 'all';
  reportMode?: ReportMode;
  analysisColumn?: number;
  analysisField?: string;
  comparisonEnabled?: boolean;
  comparisonLeft?: string;
  comparisonRight?: string;
  differencesOnly?: boolean;
  outputFormat?: OutputFormat;
  includeIndicators?: boolean;
  subfieldSep?: string;
  multiSep?: string;
  skipEmptyRows?: boolean;
  includeLeader?: boolean;
  includeNetworkZoneId?: boolean;
  includeStats?: boolean;
  maxRowsPerFile?: number;
}

export interface GenerationTimings {
  members: string;
  marc: string;
  files: string;
  sftp: string;
  total: string;
}

export interface SftpGenerationSummary {
  uploaded: number;
  failed: number;
  localPending: number;
}

export interface ReportGenerationSummary {
  status?: 'complete' | 'with_errors' | 'incomplete';
  expectedMembers?: number;
  recoveredMembers?: number;
  setName: string;
  setId: string;
  contentType: string;
  totalMembers: number;
  processedRecords: number;
  writtenRows: number;
  skippedEmptyRows: number;
  filteredOutRows: number;
  errorCount: number;
  fileCount: number;
  elapsed: string;
  stats: MarcStat[];
  timings?: GenerationTimings;
  sftp?: SftpGenerationSummary;
}

export interface RemoteFile {
  name: string;
  size: number;
  modified: string;
}

export interface UploadBatchRequest {
  sftp: SftpBackendParams;
  files: Array<{ name: string; content: string }>;
}

export interface SftpBackendParams {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  path: string;
}

export interface UploadBatchResponse {
  success: boolean;
  successCount: number;
  totalCount: number;
  results: Array<{ name: string; success: boolean; path?: string; error?: string }>;
}

export interface ListResponse {
  success: boolean;
  files: RemoteFile[];
  directory: string;
  error?: string;
}
