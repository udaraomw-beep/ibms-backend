
export const SOURCES = {
  bmb: {
    fileName: "BMB.xlsx",
    sheetName: "Data",
    tableName: "dbo.source_bmb",

    keys: [
      "material_number",
      "plant",
      "batch_number",
    ],

    columns: [
      ["Material Number", "material_number"],
      ["Plant", "plant"],
      ["Batch", "batch_number"],
      ["Preferential Origin GSP", "gsp"],
      ["TPP relevancy", "tpp"],
      ["Material Type", "material_type"],
      ["MRP Controller", "mrp_controller"],
      ["Class", "batch_class"],
      ["Batch Status", "batch_status"],
      ["Available from", "available_from", "date"],
    ],
  },

  cos: {
    fileName: "COS.xlsx",
    sheetName: "Data",
    tableName: "dbo.source_cos",

    keys: ["production_order"],

    columns: [
      ["Planned Order", "planned_order"],
      ["Order", "production_order"],
      ["Total Quantity", "total_quantity", "int"],
      ["Batch", "batch_number"],
      ["Material", "material_number"],
      ["GR Quantity", "gr_quantity", "int"],
      ["Stock Segment", "stock_segment"],
      ["Goods Recipient", "goods_recipient"],
      ["Unloading Point", "unloading_point"],
    ],
  },

  sto: {
    fileName: "STO.xlsx",
    sheetName: "Data",
    tableName: "dbo.source_sto",

    keys: ["purchase_document", "item_number"],

    columns: [
      ["Created By", "created_by"],
      ["Purch.doc.", "purchase_document"],
      ["Item", "item_number"],
      ["SPlt", "supplying_plant"],
      ["Route", "route"],
      ["Material", "material_number"],
      ["OUn", "order_unit"],
      ["Plnt", "receiving_plant"],
      ["Type", "document_type"],
      ["Storage Location", "storage_location"],
      ["PO Quantity", "po_quantity", "decimal"],
      ["OUn", "po_quantity_unit"],
      ["Deliv. Date", "delivery_date", "date"],
      [
        "Committed quantity",
        "committed_quantity",
        "decimal",
      ],
      ["Qty Delivered", "delivered_quantity", "decimal"],
      ["OUn", "delivered_quantity_unit"],
      ["D", "deletion_indicator_raw"],
      ["ODC", "odc"],
      ["DCI", "dci"],
      ["ORD_ALLOC_NUM", "order_allocation_number"],
      ["Created", "created_date", "date"],
      ["Allocated Quantity", "allocated_quantity", "decimal"],
      ["Mat.Av.Dt.", "material_available_date", "date"],
      ["Requirement Segment", "requirement_segment"],
      ["Val. Type", "valuation_type"],
      ["IStLoc", "issuing_storage_location"],
      [
        "Delivery aggregation criteria",
        "delivery_aggregation_criteria",
      ],
    ],
  },

  mes: {
    fileName: "MES.xlsx",
    sheetName: "SAPUI5 Export",
    tableName: "dbo.source_mes",

    keys: ["handling_unit_id"],

    columns: [
      ["HU ID", "handling_unit_id", "hu"],

      // MES source can contain negative quantities
      ["Quantity", "quantity", "signed_int"],

      ["Maximum Quantity", "maximum_quantity", "int"],
      ["Location ID", "location_id"],
      ["Location Description", "location_description"],
      ["PO Number", "production_order"],
      ["SKU", "sku"],
      ["Description", "description"],
      ["Stock Segment", "stock_segment"],
    ],
  },

  mesb: {
    fileName: "MESB.xlsx",
    sheetName: "Sheet1",
    tableName: "dbo.source_mesb",

    keys: ["handling_unit_id"],

    columns: [
      ["HandlingUnitId", "handling_unit_id", "hu"],
      ["ProductionOrder", "production_order"],
      ["Quantity", "quantity", "signed_int"],
      ["MaximumQuantity", "maximum_quantity", "int"],
      ["SKU", "sku"],
      ["Brand", "brand"],
    ],
  },
};
