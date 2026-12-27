import os
import sys
import pyarrow as pa
from pyiceberg.catalog.rest import RestCatalog
from pyiceberg.schema import Schema
from pyiceberg.types import IntegerType, NestedField

catalog = RestCatalog("retail", uri=sys.argv[1] + "/api/2.1/unity-catalog/iceberg-rest",
                      warehouse="retail", token=os.environ["UC_TEST_TOKEN"])
assert ("inventory",) in catalog.list_namespaces()
schema = Schema(NestedField(1, "stock", IntegerType(), required=False))
table = catalog.create_table("inventory.stock", schema)
table.append(pa.table({"stock": pa.array([4, 8], type=pa.int32())}))
assert catalog.load_table("inventory.stock").scan().to_arrow().to_pylist() == [{"stock": 4}, {"stock": 8}]
print("PyIceberg created, appended and scanned the managed table.")
