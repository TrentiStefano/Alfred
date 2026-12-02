#include "my_application.h"

#include <flutter_linux/flutter_linux.h>

#include "flutter/generated_plugin_registrant.h"

struct _MyApplication {
  GtkApplication parent_instance;
  char** dart_entrypoint_arguments;
};

G_DEFINE_TYPE(MyApplication, my_application, GTK_TYPE_APPLICATION)

struct AlfredTitleBar {
  GtkWidget* navigation;
  GtkWidget* navigation_menu;
  GtkWidget* details;
  GtkWidget* theme;
  GtkCssProvider* css;
  GdkScreen* screen;
  FlMethodChannel* channel;
};

static void send_title_bar_command(GtkWidget* widget, AlfredTitleBar* bar) {
  const auto* command = static_cast<const gchar*>(
      g_object_get_data(G_OBJECT(widget), "alfred-command"));
  g_autoptr(FlValue) args = fl_value_new_string(command);
  fl_method_channel_invoke_method(bar->channel, "command", args, nullptr,
                                  nullptr, nullptr);
}

static GtkWidget* append_menu_command(GtkWidget* menu, const gchar* label,
                                      const gchar* command,
                                      AlfredTitleBar* bar) {
  GtkWidget* item = gtk_menu_item_new_with_label(label);
  g_object_set_data(G_OBJECT(item), "alfred-command",
                    const_cast<gchar*>(command));
  g_signal_connect(item, "activate", G_CALLBACK(send_title_bar_command), bar);
  gtk_menu_shell_append(GTK_MENU_SHELL(menu), item);
  return item;
}

static GtkWidget* append_menu(GtkWidget* bar, const gchar* label) {
  GtkWidget* root = gtk_menu_item_new_with_mnemonic(label);
  GtkWidget* menu = gtk_menu_new();
  gtk_menu_item_set_submenu(GTK_MENU_ITEM(root), menu);
  gtk_menu_shell_append(GTK_MENU_SHELL(bar), root);
  return menu;
}

static void set_title_bar_theme(AlfredTitleBar* bar, bool dark) {
  const gchar* background = dark ? "#1c2432" : "#e6e9f0";
  const gchar* foreground = dark ? "#f1f5f9" : "#0f172a";
  const gchar* border = dark ? "#2e3c53" : "#d3dae4";
  g_autofree gchar* css = g_strdup_printf(
      "#alfred-title-bar { min-height: 38px; padding: 0 6px; "
      "background-image: none; background-color: %s; color: %s; "
      "border-bottom: 1px solid %s; box-shadow: none; } "
      "#alfred-title-bar menubar { background-image: none; "
      "background-color: transparent; color: %s; }",
      background, foreground, border, foreground);
  gtk_css_provider_load_from_data(bar->css, css, -1, nullptr);
}

static void configure_menu_item(GtkWidget* item, FlValue* args,
                                const gchar* label_key,
                                const gchar* enabled_key) {
  FlValue* label = fl_value_lookup_string(args, label_key);
  FlValue* enabled = fl_value_lookup_string(args, enabled_key);
  if (label && fl_value_get_type(label) == FL_VALUE_TYPE_STRING) {
    gtk_menu_item_set_label(GTK_MENU_ITEM(item), fl_value_get_string(label));
  }
  if (enabled && fl_value_get_type(enabled) == FL_VALUE_TYPE_BOOL) {
    gtk_widget_set_sensitive(item, fl_value_get_bool(enabled));
  }
}

static void handle_title_bar_call(FlMethodChannel*, FlMethodCall* call,
                                  gpointer data) {
  if (g_strcmp0(fl_method_call_get_name(call), "configure") != 0) {
    fl_method_call_respond_not_implemented(call, nullptr);
    return;
  }
  auto* bar = static_cast<AlfredTitleBar*>(data);
  FlValue* args = fl_method_call_get_args(call);
  if (!args || fl_value_get_type(args) != FL_VALUE_TYPE_MAP) {
    fl_method_call_respond_success(call, nullptr, nullptr);
    return;
  }
  FlValue* dark = fl_value_lookup_string(args, "dark");
  set_title_bar_theme(bar, dark && fl_value_get_type(dark) == FL_VALUE_TYPE_BOOL &&
                               fl_value_get_bool(dark));
  configure_menu_item(bar->navigation_menu, args, "navigationLabel",
                      "navigationEnabled");
  gtk_widget_set_tooltip_text(
      bar->navigation,
      gtk_menu_item_get_label(GTK_MENU_ITEM(bar->navigation_menu)));
  gtk_widget_set_sensitive(bar->navigation,
                           gtk_widget_get_sensitive(bar->navigation_menu));
  configure_menu_item(bar->details, args, "detailsLabel", "detailsEnabled");
  configure_menu_item(bar->theme, args, "themeLabel", "themeEnabled");
  fl_method_call_respond_success(call, nullptr, nullptr);
}

static void setup_title_bar(GtkWindow* window, FlView* view) {
  auto* bar = new AlfredTitleBar{};
  GtkWidget* header = gtk_header_bar_new();
  gtk_widget_set_name(header, "alfred-title-bar");
  // GTK places the standard buttons using the desktop decoration layout.
  gtk_header_bar_set_show_close_button(GTK_HEADER_BAR(header), TRUE);
  gtk_header_bar_set_has_subtitle(GTK_HEADER_BAR(header), FALSE);
  gtk_header_bar_set_custom_title(GTK_HEADER_BAR(header),
                                  gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 0));
  gtk_window_set_title(window, "Alfred");
  gtk_window_set_titlebar(window, header);

  bar->navigation = gtk_button_new_with_label("Navigation");
  g_object_set_data(G_OBJECT(bar->navigation), "alfred-command",
                    const_cast<gchar*>("navigation"));
  g_signal_connect(bar->navigation, "clicked",
                   G_CALLBACK(send_title_bar_command), bar);
  gtk_header_bar_pack_start(GTK_HEADER_BAR(header), bar->navigation);

  GtkWidget* menu_bar = gtk_menu_bar_new();
  GtkWidget* file_menu = append_menu(menu_bar, "_File");
  append_menu_command(file_menu, "Settings", "settings", bar);
  append_menu_command(file_menu, "Main Agent Thread", "thread", bar);
  append_menu_command(file_menu, "Edit Agent…", "editAgent", bar);
  gtk_menu_shell_append(GTK_MENU_SHELL(file_menu),
                        gtk_separator_menu_item_new());
  GtkWidget* quit = gtk_menu_item_new_with_label("Quit Alfred");
  g_signal_connect_swapped(quit, "activate", G_CALLBACK(gtk_window_close),
                           window);
  gtk_menu_shell_append(GTK_MENU_SHELL(file_menu), quit);
  GtkWidget* view_menu = append_menu(menu_bar, "_View");
  bar->navigation_menu =
      append_menu_command(view_menu, "Collapse navigation", "navigation", bar);
  bar->details =
      append_menu_command(view_menu, "Show Thread details", "details", bar);
  bar->theme = append_menu_command(view_menu, "Use dark theme", "theme", bar);
  gtk_header_bar_pack_start(GTK_HEADER_BAR(header), menu_bar);
  gtk_widget_show_all(header);

  bar->screen = gtk_window_get_screen(window);
  bar->css = gtk_css_provider_new();
  gtk_style_context_add_provider_for_screen(
      bar->screen, GTK_STYLE_PROVIDER(bar->css),
      GTK_STYLE_PROVIDER_PRIORITY_APPLICATION);
  set_title_bar_theme(bar, false);

  g_autoptr(FlStandardMethodCodec) codec = fl_standard_method_codec_new();
  bar->channel = fl_method_channel_new(
      fl_engine_get_binary_messenger(fl_view_get_engine(view)),
      "alfred/title_bar", FL_METHOD_CODEC(codec));
  fl_method_channel_set_method_call_handler(bar->channel, handle_title_bar_call,
                                            bar, nullptr);
  g_object_set_data_full(G_OBJECT(window), "alfred-title-bar", bar,
                         [](gpointer data) {
    auto* bar = static_cast<AlfredTitleBar*>(data);
    fl_method_channel_set_method_call_handler(bar->channel, nullptr, nullptr,
                                              nullptr);
    g_object_unref(bar->channel);
    gtk_style_context_remove_provider_for_screen(
        bar->screen, GTK_STYLE_PROVIDER(bar->css));
    g_object_unref(bar->css);
    delete bar;
  });
}

// Called when first Flutter frame received.
static void first_frame_cb(MyApplication* self, FlView* view) {
  gtk_widget_show(gtk_widget_get_toplevel(GTK_WIDGET(view)));
}

// Implements GApplication::activate.
static void my_application_activate(GApplication* application) {
  MyApplication* self = MY_APPLICATION(application);
  GtkWindow* window =
      GTK_WINDOW(gtk_application_window_new(GTK_APPLICATION(application)));

  gtk_window_set_default_size(window, 1280, 720);

  g_autoptr(FlDartProject) project = fl_dart_project_new();
  g_autofree gchar* icon_path = g_build_filename(
      fl_dart_project_get_assets_path(project), "assets", "launcher.png", NULL);
  gtk_window_set_icon_from_file(window, icon_path, nullptr);
  fl_dart_project_set_dart_entrypoint_arguments(
      project, self->dart_entrypoint_arguments);

  FlView* view = fl_view_new(project);
  setup_title_bar(window, view);
  GdkRGBA background_color;
  // Background defaults to black, override it here if necessary, e.g. #00000000
  // for transparent.
  gdk_rgba_parse(&background_color, "#000000");
  fl_view_set_background_color(view, &background_color);
  gtk_widget_show(GTK_WIDGET(view));
  gtk_container_add(GTK_CONTAINER(window), GTK_WIDGET(view));

  // Show the window when Flutter renders.
  // Requires the view to be realized so we can start rendering.
  g_signal_connect_swapped(view, "first-frame", G_CALLBACK(first_frame_cb),
                           self);
  gtk_widget_realize(GTK_WIDGET(view));

  fl_register_plugins(FL_PLUGIN_REGISTRY(view));

  gtk_widget_grab_focus(GTK_WIDGET(view));
}

// Implements GApplication::local_command_line.
static gboolean my_application_local_command_line(GApplication* application,
                                                  gchar*** arguments,
                                                  int* exit_status) {
  MyApplication* self = MY_APPLICATION(application);
  // Strip out the first argument as it is the binary name.
  self->dart_entrypoint_arguments = g_strdupv(*arguments + 1);

  g_autoptr(GError) error = nullptr;
  if (!g_application_register(application, nullptr, &error)) {
    g_warning("Failed to register: %s", error->message);
    *exit_status = 1;
    return TRUE;
  }

  g_application_activate(application);
  *exit_status = 0;

  return TRUE;
}

// Implements GApplication::startup.
static void my_application_startup(GApplication* application) {
  // MyApplication* self = MY_APPLICATION(object);

  // Perform any actions required at application startup.

  G_APPLICATION_CLASS(my_application_parent_class)->startup(application);
}

// Implements GApplication::shutdown.
static void my_application_shutdown(GApplication* application) {
  // MyApplication* self = MY_APPLICATION(object);

  // Perform any actions required at application shutdown.

  G_APPLICATION_CLASS(my_application_parent_class)->shutdown(application);
}

// Implements GObject::dispose.
static void my_application_dispose(GObject* object) {
  MyApplication* self = MY_APPLICATION(object);
  g_clear_pointer(&self->dart_entrypoint_arguments, g_strfreev);
  G_OBJECT_CLASS(my_application_parent_class)->dispose(object);
}

static void my_application_class_init(MyApplicationClass* klass) {
  G_APPLICATION_CLASS(klass)->activate = my_application_activate;
  G_APPLICATION_CLASS(klass)->local_command_line =
      my_application_local_command_line;
  G_APPLICATION_CLASS(klass)->startup = my_application_startup;
  G_APPLICATION_CLASS(klass)->shutdown = my_application_shutdown;
  G_OBJECT_CLASS(klass)->dispose = my_application_dispose;
}

static void my_application_init(MyApplication* self) {}

MyApplication* my_application_new() {
  // Set the program name to the application ID, which helps various systems
  // like GTK and desktop environments map this running application to its
  // corresponding .desktop file. This ensures better integration by allowing
  // the application to be recognized beyond its binary name.
  g_set_prgname(APPLICATION_ID);

  return MY_APPLICATION(g_object_new(my_application_get_type(),
                                     "application-id", APPLICATION_ID, "flags",
                                     G_APPLICATION_NON_UNIQUE, nullptr));
}
