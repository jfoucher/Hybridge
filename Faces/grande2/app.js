/*
 * Grande II — the grand complication, sized for the wrist: the same
 * thirteen analog complications on large dials (calendar with
 * moonphase aperture and coaxial date+weekday hands, steps+active
 * coaxial pair, heart rate, temperature, UV), a month fan and three
 * rim gauges (calories, rain chance, power reserve).  Temperature,
 * rain and UV come from the phone via the req_data("weatherInfo")
 * round-trip; their hands rest at the low end until data arrives.
 */
return {
	"node_name": '',
	"manifest": { "timers": ['tick', 'hands'] },
	"persist": {},
	"config": {},

	"visible": false,
	"handled_start_app_seq": null,
	"minutes": 0,

	"init": function () {},

	"is_button": function (event) {
		var t = event.type || '';
		return t.indexOf('top_') === 0
			|| t.indexOf('middle_') === 0
			|| t.indexOf('bottom_') === 0;
	},

	"fmt_steps": function (n) {
		n = n || 0;
		if (n >= 10000)
			return (Math.floor(n / 100) / 10) + 'k';
		return '' + n;
	},

	// Sakamoto's method; m is 1..12, returns 0=Sunday
	"day_of_week": function (y, m, d) {
		var t = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
		if (m < 3)
			y -= 1;
		return (y + Math.floor(y / 4) - Math.floor(y / 100)
			+ Math.floor(y / 400) + t[m - 1] + d) % 7;
	},

	"ask_weather": function () {
		if (typeof req_data === 'function')
			req_data(this.node_name, '"weatherInfo":{}', 5000, true);
	},

	// the phone's answer, or null while it is stale/absent
	"weather": function (c) {
		var w = c.weatherInfo;
		if (w && typeof w.temp === 'number'
			&& (!w.alive || w.alive > Math.floor(get_unix_time())))
			return w;
		return null;
	},

	"deg_sin": function (x) {
		return Math.sin(x * (Math.PI / 180.0));
	},

	// Julian day of new moon number k (k = 0 is the one of 2000-01-06),
	// Meeus ch. 49 with only the three leading periodic terms — within
	// ~0.05 d of the full series, a hundredth of a phase here.
	"new_moon": function (k) {
		var t = k / 1236.85;
		var mp = 201.5643 + 385.81693528 * k;   // moon's mean anomaly
		return 2451550.09766 + 29.530588861 * k + 0.00015437 * t * t
			- 0.40720 * this.deg_sin(mp)
			+ 0.17241 * this.deg_sin(2.5534 + 29.10535670 * k)
			+ 0.01608 * this.deg_sin(2 * mp);
	},

	// where we are in the current lunation: 0 at new, 1 at the next new.
	// Both ends are *true* new moons, not a mean lunation counted off a
	// fixed epoch — the orbit is elliptical, so a real new moon falls up
	// to ~0.6 d either side of the mean one, and a phase here is only
	// 3.7 d wide.  Time of day matters for the same reason, so this
	// reads the clock rather than the date.  Dividing by the month's own
	// length rather than the mean 29.53 d keeps the fraction under 1:
	// months run 29.27 to 29.84 d, and a long one would otherwise run
	// off the end of the sprite list half a day before it ended.
	"moon_frac": function () {
		// the phase is a sky event, the same in every time zone, so this
		// is UTC — no time_zone_local offset
		var jd = get_unix_time() / 86400.0 + 2440587.5;
		var k = Math.floor((jd - 2451550.09766) / 29.530588861);
		var nm = this.new_moon(k);
		if (nm > jd)                    // mean lunation k has not run yet
			nm = this.new_moon(--k);
		var next = this.new_moon(k + 1);
		if (next <= jd) {               // ... or it is already over
			k += 1;
			nm = next;
			next = this.new_moon(k + 1);
		}
		return (jd - nm) / (next - nm);
	},

	// phase index 0..7; round, not floor, so each sprite is centred on
	// its phase and new/full show on the day the event happens
	"moon_phase": function () {
		return Math.round(this.moon_frac() * 8) % 8;
	},

	// 300-degree instrument scale: 0 -> -150deg, 1 -> +150deg
	"gauge": function (frac) {
		if (frac > 1) frac = 1;
		if (frac < 0) frac = 0;
		return (Math.round(-150 + frac * 300) + 360) % 360;
	},

	"compute": function () {
		var c = (typeof get_common === 'function') ? get_common() : common;
		var goal = (c.daily_goal && c.daily_goal.steps) || 6000;
		var month = (c.month || 0) + 1;
		var date = c.date || 1;
		var dow = this.day_of_week(c.year || 2026, month, date);
		var bpm = c.hr_bpm || 0;
		var soc = c.battery_soc || 0;
		var kcal = c.calories || 0;
		var w = this.weather(c);
		// temperature dial reads -10..40 C; the phone may send F
		var temp = w
			? (w.unit === 'f' ? (w.temp - 32) * 5 / 9 : w.temp)
			: -10;
		var uv = (w && typeof w.uv === 'number') ? w.uv : 0;
		var rain = (w && typeof w.rain === 'number') ? w.rain : 0;
		return {
			"json_file": 'grande2_layout',
			"moon": 'phase' + this.moon_phase(),
			"daterot": Math.round((date - 1) * 360 / 31),
			"dowrot": Math.round(dow * 360 / 7),
			"monrot": (Math.round(-60 + (month - 1) * 120 / 11) + 360) % 360,
			"karc": 30 + Math.max(1, Math.round(
				Math.min(kcal / 800, 1) * 60)),
			"steprot": this.gauge((c.step_count || 0) / goal),
			"actrot": this.gauge((c.active_minutes || 0) / 60),
			"hrrot": this.gauge(bpm > 0 ? (bpm - 40) / 100 : 0),
			"temprot": this.gauge((temp + 10) / 50),
			"uvrot": this.gauge(uv / 11),
			"rarc": 90 + Math.max(1, Math.round(
				Math.min(rain / 100, 1) * 60)),
			"barc": 210 + Math.max(1, Math.round(soc * 0.6))
		};
	},

	"draw": function (response, full) {
		response.draw = { "update_type": full ? 'du4' : 'gu4' };
		response.draw[this.node_name] = {
			"layout_function": 'layout_parser_json',
			"layout_info": this.compute()
		};
	},

	"move_hands": function (response) {
		if (typeof enable_time_telling !== 'function')
			return;
		var pos = enable_time_telling();
		this.telling = true;
		if (pos)
			response.move = {
				"h": pos.hour_pos,
				"m": pos.minute_pos,
				"is_relative": false
			};
	},

	// The phone can push {"<this app>._.config.start_app": name,
	// "<this app>._.config.start_app_seq": n} to launch another app
	// (e.g. workoutApp) without a physical button, using the same
	// open_app action the button_assignments path below already uses.
	// start_app_seq is a value the phone bumps on every push: without
	// it, this.config still reads the last-launched name on every
	// later common_update (a battery tick, a step-count change, ...)
	// and would re-open that app on each one. Only a *new* seq is a
	// fresh request; gated on visible since launching another app only
	// makes sense from the face that is actually on screen.
	"check_start_app": function (response) {
		if (!this.visible)
			return;
		var cfg = this.config || {};
		var target = cfg.start_app;
		var seq = cfg.start_app_seq;
		if (is_empty_string(target) || seq === this.handled_start_app_seq)
			return;
		this.handled_start_app_seq = seq;
		response.action = { "type": 'open_app', "node_name": target, "class": 'watch_app' };
	},

	"handler": function (event, response) {
		var t = event.type;
		if (t === 'system_state_update' && event.de) {
			if (event.le === 'visible') {
				this.visible = true;
				this.minutes = 0;
				this.move_hands(response);
				this.draw(response, true);
				start_timer(this.node_name, 'tick', 60000);
				this.ask_weather();
			} else {
				this.visible = false;
				stop_timer(this.node_name, 'tick');
			}
		} else if (t === 'ui_boot_up_done') {
			// reclaim the watchface slot after a reboot
			response.action = { "type": 'go_visible', "class": 'home' };
		} else if (t === 'timer_expired') {
			if (is_this_timer_expired(event, this.node_name, 'hands')) {
				// wrist flick over: put the hands back on time
				this.move_hands(response);
			}
			if (this.visible
				&& is_this_timer_expired(event, this.node_name, 'tick')) {
				this.minutes += 1;
				// full refresh every 15 min keeps ghosting down
				this.draw(response, (this.minutes % 15) === 0);
				start_timer(this.node_name, 'tick', 60000);
				// refresh weather every 5 minutes while visible
				if ((this.minutes % 5) === 0)
					this.ask_weather();
			}
		} else if (t === 'time_telling_update') {
			if (this.telling !== false)
				this.move_hands(response);
			if (this.visible)
				this.draw(response, false);
		} else if (t === 'common_update' || t === 'display_data_updated' || t === 'node_config_update') {
			this.check_start_app(response);
			if (this.visible)
				this.draw(response, false);
		} else if (t === 'flick_away') {
			// wrist flick: swing the hands out of the way with a full
			// relative turn, then the 'hands' timer puts them back
			// (same mechanic as the GB open-source watchface)
			if (typeof disable_time_telling === 'function')
				disable_time_telling();
			this.telling = false;
			response.move = { "h": 360, "m": -360, "is_relative": true };
			start_timer(this.node_name, 'hands', 2200);
		} else if (event.is_button_event || this.is_button(event)) {
			// per-face shortcuts if configured (GB button_assignments),
			// otherwise hand the event back to the system so the
			// master._.config.buttons shortcuts keep working
			var a = this.config && this.config.button_assignments;
			var handled = false;
			for (var i in a) {
				if (a[i] && a[i].button_evt === t) {
					response.action = {
						"type": 'open_app',
						"node_name": a[i].name,
						"class": 'watch_app'
					};
					handled = true;
				}
			}
			if (!handled && typeof forward_input === 'function')
				forward_input(event, [], {});
		}
	}
};
