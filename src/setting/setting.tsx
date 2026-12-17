import {
  AllDataSourceTypes,
  DataSourceTypes,
  getAppStore,
  Immutable,
  React,
  type UseDataSource,
} from "jimu-core";
import { type AllWidgetSettingProps } from "jimu-for-builder";
import { DataSourceSelector } from "jimu-ui/advanced/data-source-selector";
import { Label, NumericInput, Switch, TextInput } from "jimu-ui";
import { type Config, type IMConfig, type IndicatorChildConfig } from "../config";
import AgriPopupSettingPanel from "./agri-popup-setting";
import AgriAccessSettingPanel from "./agri-access-setting";
import {
  normalizeAgriServiceUrls,
  setAgriServiceUrls,
  type AgriServiceUrls,
} from "../shared/agri-service-urls";
import { hasAsMutable, toPlainArray } from "./plain-value";
import {
  isWebMapSource,
  listFailedWebMapSourceIds,
  readSettingDataSourceType,
  splitWebMapSelection,
} from "./webmap-source";
import { installAgriCorsGuard, recreateDataSource } from "../shared/agri-cors-guard";

export default class Setting extends React.PureComponent<
  AllWidgetSettingProps<IMConfig>
> {
  private readonly mapSettingsRef = React.createRef<HTMLDivElement>();
  /**
   * One list for the map and its layers. WebMap comes from jimu-core
   * AllDataSourceTypes (portal ExB 1.18 no longer exports ArcGISDataSourceTypes
   * from jimu-arcgis). A WebMap picked here becomes the connected map; before,
   * a WebMap added with "Add new data" was invisible in a layers-only list.
   */
  private readonly supportedTypes = Immutable.from<AllDataSourceTypes[]>([
    DataSourceTypes.FeatureLayer,
    DataSourceTypes.MapService,
    AllDataSourceTypes.WebMap,
  ]);
  componentDidMount(): void {
    window.addEventListener(
      "agri-main:map-settings-request",
      this.onMapSettingsRequest as EventListener,
    );
    void this.repairWebMapSources();
  }

  /**
   * In Builder a WebMap may already have failed: its layers' first requests
   * went without a token and the server's IIS answered 403 "not allowed for
   * your territory" (no CORS headers), or the JS API routed the whole host
   * through the 403 portal proxy. Select data then lists it without its
   * layers. Share the portal token with the server, remove that route and
   * create the failed WebMaps again (with their layers).
   */
  private readonly repairWebMapSources = async (): Promise<void> => {
    setAgriServiceUrls(this.props.config?.serviceUrls);
    await installAgriCorsGuard();
    const failed = listFailedWebMapSourceIds(getAppStore().getState());
    await Promise.all(
      failed.map((id) => recreateDataSource(id, true).catch((): null => null)),
    );
  };

  componentWillUnmount(): void {
    window.removeEventListener(
      "agri-main:map-settings-request",
      this.onMapSettingsRequest as EventListener,
    );
  }

  private readonly onMapSettingsRequest = (event: CustomEvent<{ widgetId?: string }>): void => {
    if (event.detail?.widgetId !== this.props.id) return;
    this.mapSettingsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    this.mapSettingsRef.current?.classList.add("agri-map-settings-active");
    window.setTimeout(
      () => { this.mapSettingsRef.current?.classList.remove("agri-map-settings-active"); },
      1200,
    );
  };

  private ensureConfig(): IMConfig {
    return (
      this.props.config ??
      Immutable.from<Config>({
        leftPanelWidthPercent: 26,
        bottomRowFraction: 38,
        indicator: {
          useApiDataSource: false,
          statOperation: "sum",
          attributeField: "maydon",
          label: "Ekin maydonlari",
          unitLabel: "ga",
          decimalPlaces: 0,
          excludeZeroValues: true,
        },
        agriPopup: {
          fieldsToShow: [],
          titleField: "",
          labels: {},
          settings: {
            zoomToSelection: true,
            showMapPopup: false,
            showAttachments: true,
          },
          chartEnabled: false,
          chartType: "bar",
          chartTitle: "",
          chartFields: [],
          chartColor: "#00a8e8",
        },
      })
    );
  }

  private updateConfig(patch: Record<string, unknown>): void {
    const current = this.ensureConfig();
    const next = current.merge(patch as Partial<Config>);
    this.props.onSettingChange({
      id: this.props.id,
      config: next,
    });
  }

  private updateIndicator(patch: Record<string, unknown>): void {
    const current = this.ensureConfig();
    const indicatorPatch = patch as Partial<IndicatorChildConfig>;
    const indicator = current.indicator?.merge
      ? current.indicator.merge(indicatorPatch)
      : Immutable.from<IndicatorChildConfig>({ ...current.indicator, ...indicatorPatch });
    this.props.onSettingChange({
      id: this.props.id,
      config: current.set("indicator", indicator),
    });
  }

  private readServiceUrlsPlain(): Partial<AgriServiceUrls> {
    const raw: unknown = this.ensureConfig().serviceUrls;
    if (!raw) return {};
    if (hasAsMutable<Partial<AgriServiceUrls>>(raw)) {
      return raw.asMutable({ deep: true });
    }
    return { ...(raw as Partial<AgriServiceUrls>) };
  }

  private serviceUrlValue(key: keyof AgriServiceUrls): string {
    const fromConfig = this.readServiceUrlsPlain()[key];
    return String(fromConfig ?? "").trim();
  }

  private mergeServiceUrl(key: keyof AgriServiceUrls, raw: string): void {
    const next = { ...this.readServiceUrlsPlain() };
    const value = String(raw ?? "").trim();
    if (value) next[key] = value;
    else delete next[key];
    this.updateConfig({
      serviceUrls: Object.keys(next).length ? Immutable.from(next) : undefined,
    });
  }

  private toPlainArray(value: unknown): unknown[] {
    return toPlainArray(value);
  }

  /** The connected WebMap counts as a WebMap even before its type is known. */
  private readonly isWebMap = (source: UseDataSource): boolean =>
    (!!source?.dataSourceId &&
      source.dataSourceId === String(this.ensureConfig().webMapDataSourceId || "")) ||
    isWebMapSource(source, readSettingDataSourceType);

  private readonly onDataSourceChange = (useDataSources: unknown): void => {
    const next = this.toPlainArray(useDataSources) as UseDataSource[];
    const { useDataSources: stored, webMapDataSourceId } = splitWebMapSelection(next, this.isWebMap);
    this.props.onSettingChange({
      id: this.props.id,
      useDataSources: stored,
      config: this.ensureConfig().set("webMapDataSourceId", webMapDataSourceId),
    });
  };

  render() {
    const cfg = this.ensureConfig();
    const indicator = cfg.indicator || Immutable.from<IndicatorChildConfig>({});
    const defaultUrls = normalizeAgriServiceUrls();
    const serviceUrlFields: Array<{
      key: keyof AgriServiceUrls;
      label: string;
    }> = [
      { key: "portalOrigin", label: "Portal origin" },
      { key: "portalUrl", label: "Portal URL" },
      { key: "arcgisServer", label: "ArcGIS Server base" },
      { key: "tableDataUrl", label: "Agri_table_data URL" },
      { key: "vegetationIndicesUrl", label: "Vegetation indices URL" },
      { key: "polygonApiBaseUrl", label: "Polygon API base URL" },
      { key: "adminRegionsUrl", label: "Admin regions URL" },
      { key: "adminDistrictsUrl", label: "Admin districts URL" },
      { key: "reserveLandUrl", label: "Reserve land URL" },
      { key: "unusedLandUrl", label: "Unused land URL" },
      { key: "cropPlanUrl", label: "Crop Agro plan (agri_crop) URL" },
    ];
    const allSources = this.toPlainArray(this.props.useDataSources) as UseDataSource[];

    return (
      <div style={{ padding: 16 }}>
        <h4 style={{ marginBottom: 10 }}>AgriDashboard</h4>
        <p style={{ marginBottom: 14, fontSize: 12, color: "#5b6b7a" }}>
          Self-contained dashboard (embedded copies of all Agri3 child widgets).
          Layout: AgriLocalization header, AgriRegion10 + map on top,
          AgriPie10 / AgriGraff10 / AgriBar10 on bottom, AgriIndicator10 on
          the map. Does not require standalone Agri3 widgets on the page.
          The map is built into this widget. Select an ArcGIS Web Map and/or its
          layers below (nothing loads without a connected WebMap); no separate
          Map widget is required.
        </p>

        <div
          ref={this.mapSettingsRef}
          style={{ marginBottom: 14, padding: 10, borderRadius: 6 }}
        >
          <div style={{ fontWeight: 600, marginBottom: 6 }}>Xarita va ma’lumotlar</div>
          <div style={{ marginBottom: 7, fontSize: 12, color: "#5b6b7a" }}>
            «Select data» orqali Web Map’ni yoki uning qatlamlarini tanlang (bitta
            Web Map ulanadi). Hech narsa tanlanmasa xarita ochilmaydi va widgetlar
            ma’lumot yuklamaydi. Xaritadagi maydonlar ekin turiga qarab «Ekin turi»
            diagrammasidagi ranglar bilan bo‘yaladi.
          </div>
          <DataSourceSelector
            mustUseDataSource
            types={this.supportedTypes}
            useDataSources={Immutable.from(allSources)}
            onChange={this.onDataSourceChange}
            widgetId={this.props.id}
            hideDataView
            isMultiple
          />
        </div>

        <div style={{ marginBottom: 14 }}>
          <Label style={{ display: "block", marginBottom: 6 }}>
            Left panel width (%)
          </Label>
          <NumericInput
            min={18}
            max={45}
            size="sm"
            value={cfg.leftPanelWidthPercent || 26}
            onAcceptValue={(value) =>
              { this.updateConfig({ leftPanelWidthPercent: value }); }
            }
          />
        </div>

        <div style={{ marginBottom: 14 }}>
          <Label style={{ display: "block", marginBottom: 6 }}>
            Bottom row height (%)
          </Label>
          <NumericInput
            min={28}
            max={55}
            size="sm"
            value={cfg.bottomRowFraction || 38}
            onAcceptValue={(value) =>
              { this.updateConfig({ bottomRowFraction: value }); }
            }
          />
        </div>

        <div style={{ marginBottom: 14 }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>
            Service URLs (optional overrides)
          </div>
          <p style={{ marginBottom: 10, fontSize: 12, color: "#5b6b7a" }}>
            Leave empty to use production defaults (sgm.uzspace.uz).
          </p>
          {serviceUrlFields.map(({ key, label }) => (
            <div key={key} style={{ marginBottom: 10 }}>
              <Label style={{ display: "block", marginBottom: 6 }}>
                {label}
              </Label>
              <TextInput
                size="sm"
                value={this.serviceUrlValue(key)}
                placeholder={defaultUrls[key]}
                onAcceptValue={(value) => { this.mergeServiceUrl(key, value); }}
                onBlur={(e) =>
                  { this.mergeServiceUrl(
                    key,
                    (e.target as HTMLInputElement).value,
                  ); }
                }
              />
            </div>
          ))}
        </div>

        <div style={{ marginBottom: 14 }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>
            Logout (SSO / OneID)
          </div>
          <p style={{ marginBottom: 10, fontSize: 12, color: "#5b6b7a" }}>
            External SSO (Keycloak / OneID) logout URL. Without it, logout only
            closes the Portal session and the SSO button signs the user back in
            without credentials. {"{redirect_uri}"} is replaced automatically
            with the Portal sign-out address.
          </p>
          <TextInput
            size="sm"
            value={String(cfg.ssoLogoutUrl || "")}
            placeholder="https://sso.example.uz/realms/org/protocol/openid-connect/logout?client_id=...&post_logout_redirect_uri={redirect_uri}"
            onChange={(e) => {
              this.updateConfig({
                ssoLogoutUrl: (e.target as HTMLInputElement).value.trim(),
              });
            }}
          />
        </div>

        <AgriPopupSettingPanel {...this.props} />

        <AgriAccessSettingPanel {...this.props} />

        <h5 style={{ margin: "16px 0 8px" }}>Map overlay indicator (API)</h5>

        <label
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            marginBottom: 10,
          }}
        >
          <Switch
            checked={indicator.useApiDataSource !== false}
            onChange={(e) =>
              { this.updateIndicator({
                useApiDataSource: (e.target as HTMLInputElement).checked,
              }); }
            }
          />
          <span>Use API data source</span>
        </label>

        <div style={{ marginBottom: 10 }}>
          <Label style={{ display: "block", marginBottom: 6 }}>
            API endpoint
          </Label>
          <TextInput
            size="sm"
            value={indicator.apiEndpoint || ""}
            onChange={(e) =>
              { this.updateIndicator({
                apiEndpoint: (e.target as HTMLInputElement).value,
              }); }
            }
            placeholder="https://apisoil.sgm.uzspace.uz/api/v1/..."
          />
        </div>

        <div style={{ marginBottom: 10 }}>
          <Label style={{ display: "block", marginBottom: 6 }}>
            Response field
          </Label>
          <TextInput
            size="sm"
            value={indicator.responseField || "total"}
            onChange={(e) =>
              { this.updateIndicator({
                responseField: (e.target as HTMLInputElement).value,
              }); }
            }
          />
        </div>

        <div style={{ marginBottom: 10 }}>
          <Label style={{ display: "block", marginBottom: 6 }}>Label</Label>
          <TextInput
            size="sm"
            value={indicator.label || "Ekin maydonlari"}
            onChange={(e) =>
              { this.updateIndicator({
                label: (e.target as HTMLInputElement).value,
              }); }
            }
          />
        </div>

        <div style={{ marginBottom: 10 }}>
          <Label style={{ display: "block", marginBottom: 6 }}>Unit</Label>
          <TextInput
            size="sm"
            value={indicator.unitLabel || "ga"}
            onChange={(e) =>
              { this.updateIndicator({
                unitLabel: (e.target as HTMLInputElement).value,
              }); }
            }
          />
        </div>
      </div>
    );
  }
}
