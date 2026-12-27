import io.unitycatalog.client.ApiClient;
import io.unitycatalog.client.api.CatalogsApi;
import io.unitycatalog.client.api.GrantsApi;
import io.unitycatalog.client.api.SchemasApi;
import io.unitycatalog.client.api.TablesApi;
import io.unitycatalog.client.model.*;
import java.util.List;

class UnityCheck {
    public static void main(String[] args) throws Exception {
        var client = new ApiClient();
        client.updateBaseUri(args[0] + "/api/2.1/unity-catalog");
        client.setRequestInterceptor(r -> r.header("Authorization", "Bearer " + System.getenv("UC_TEST_TOKEN")));
        var catalogs = new CatalogsApi(client);
        var schemas = new SchemasApi(client);
        var tables = new TablesApi(client);
        catalogs.createCatalog(new CreateCatalog().name("retail"));
        schemas.createSchema(new CreateSchema().name("inventory").catalogName("retail"));
        var t = tables.createTable(new CreateTable().catalogName("retail").schemaName("inventory")
            .name("products").tableType(TableType.EXTERNAL).dataSourceFormat(DataSourceFormat.DELTA)
            .storageLocation("s3://retail/products")
            .addColumnsItem(new ColumnInfo().name("id").position(0).nullable(false)
                .typeName(ColumnTypeName.INT).typeText("int")));
        var full = "retail.inventory.products";
        if (!t.getTableId().equals(tables.getTable(full, null, null).getTableId()))
            throw new AssertionError("Table ID mismatch");
        if (tables.listTables("retail", "inventory", 10, null).getTables().size() != 1)
            throw new AssertionError("Unexpected list size");
        var grants = new GrantsApi(client);
        grants.update(SecurableType.TABLE, full, new UpdatePermissions().addChangesItem(
            new PermissionsChange().principal("buyer").add(List.of(Privilege.SELECT)).remove(List.of())));
        if (grants.get(SecurableType.TABLE, full, "buyer").getPrivilegeAssignments().size() != 1)
            throw new AssertionError("Missing grant");
        System.out.println("Java created and read a Delta registration and granted SELECT.");
    }
}
