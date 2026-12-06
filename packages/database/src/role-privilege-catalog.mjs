const tablePrivileges = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
  'MAINTAIN',
];

export async function effectiveTablePrivileges(client) {
  return (
    await client.query(
      `SELECT namespace_info.nspname AS schema_name,
              table_info.relname AS table_name,
              privilege_info.privilege,
              has_table_privilege(current_user, table_info.oid, privilege_info.privilege) AS granted,
              has_table_privilege(
                current_user,
                table_info.oid,
                privilege_info.privilege || ' WITH GRANT OPTION'
              ) AS grantable
       FROM pg_class AS table_info
       JOIN pg_namespace AS namespace_info ON namespace_info.oid = table_info.relnamespace
       CROSS JOIN unnest($1::text[]) AS privilege_info(privilege)
       WHERE namespace_info.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
         AND namespace_info.nspname !~ '^pg_temp_[0-9]+$'
         AND namespace_info.nspname !~ '^pg_toast_temp_[0-9]+$'
         AND table_info.relkind IN ('r', 'p', 'v', 'm', 'f')
       ORDER BY namespace_info.nspname, table_info.relname, privilege_info.privilege`,
      [tablePrivileges],
    )
  ).rows.filter((row) => row.granted === true || row.grantable === true);
}

export async function findAccessibleExtraSchemas(client, userName) {
  const extraSchemaPrivileges = await client.query(
    `SELECT namespace_info.nspname AS name,
            pg_get_userbyid(namespace_info.nspowner) AS owner,
            has_schema_privilege(current_user, namespace_info.oid, 'USAGE') AS usage,
            has_schema_privilege(
              current_user,
              namespace_info.oid,
              'USAGE WITH GRANT OPTION'
            ) AS usage_grantable,
            has_schema_privilege(current_user, namespace_info.oid, 'CREATE') AS create_allowed,
            has_schema_privilege(
              current_user,
              namespace_info.oid,
              'CREATE WITH GRANT OPTION'
            ) AS create_grantable
     FROM pg_namespace AS namespace_info
     WHERE namespace_info.nspname <> 'public'
       AND namespace_info.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
       AND namespace_info.nspname !~ '^pg_temp_[0-9]+$'
       AND namespace_info.nspname !~ '^pg_toast_temp_[0-9]+$'
     ORDER BY namespace_info.nspname`,
  );
  return extraSchemaPrivileges.rows.filter(
    (row) =>
      row.owner === userName ||
      row.usage === true ||
      row.usage_grantable === true ||
      row.create_allowed === true ||
      row.create_grantable === true,
  );
}

export function queryOwnedSchemaObjects(client) {
  return client.query(
    `SELECT 'schema' AS object_type,
            namespace_info.nspname AS schema_name,
            namespace_info.nspname AS name
     FROM pg_namespace AS namespace_info
     WHERE namespace_info.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
       AND namespace_info.nspname !~ '^pg_temp_[0-9]+$'
       AND namespace_info.nspname !~ '^pg_toast_temp_[0-9]+$'
       AND pg_get_userbyid(namespace_info.nspowner) = session_user
     UNION ALL
     SELECT 'type' AS object_type,
            namespace_info.nspname AS schema_name,
            type_info.typname AS name
     FROM pg_type AS type_info
     JOIN pg_namespace AS namespace_info ON namespace_info.oid = type_info.typnamespace
     WHERE namespace_info.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
       AND namespace_info.nspname !~ '^pg_temp_[0-9]+$'
       AND namespace_info.nspname !~ '^pg_toast_temp_[0-9]+$'
       AND pg_get_userbyid(type_info.typowner) = session_user
     UNION ALL
     SELECT 'relation' AS object_type,
            namespace_info.nspname AS schema_name,
            relation_info.relname AS name
     FROM pg_class AS relation_info
     JOIN pg_namespace AS namespace_info ON namespace_info.oid = relation_info.relnamespace
     WHERE namespace_info.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
       AND namespace_info.nspname !~ '^pg_temp_[0-9]+$'
       AND namespace_info.nspname !~ '^pg_toast_temp_[0-9]+$'
       AND relation_info.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
       AND pg_get_userbyid(relation_info.relowner) = session_user
     UNION ALL
     SELECT 'extension' AS object_type,
            NULL::name AS schema_name,
            extension_info.extname AS name
     FROM pg_extension AS extension_info
     WHERE pg_get_userbyid(extension_info.extowner) = session_user
     UNION ALL
     SELECT 'routine' AS object_type,
            namespace_info.nspname AS schema_name,
            routine_info.proname AS name
     FROM pg_proc AS routine_info
     JOIN pg_namespace AS namespace_info ON namespace_info.oid = routine_info.pronamespace
     WHERE namespace_info.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
       AND namespace_info.nspname !~ '^pg_temp_[0-9]+$'
       AND namespace_info.nspname !~ '^pg_toast_temp_[0-9]+$'
       AND pg_get_userbyid(routine_info.proowner) = session_user
     ORDER BY object_type, schema_name, name`,
  );
}
