export function organizationNameKey(name: string): string;
export function reviewedOrganizationType(name: string): 'institution' | 'company' | undefined;
export function reviewedOrganizationNames(name: string): readonly string[] | undefined;
export function isNonOrganizationName(name: string): boolean;
/** For generated organization drafts only. Does not verify provenance or catalog uniqueness. */
export function organizationIdentityIssue(resource: {
  name: string;
  type: 'company' | 'institution';
  evidence: readonly { quote: string }[];
}): 'not_organization' | 'type_conflict' | 'name_not_quoted' | null;
